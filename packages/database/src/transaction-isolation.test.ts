import { sql } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { drivers, freshConnections, freshDatabase, MYSQL_URL, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import type { Connection, Transaction } from './index.ts';
import { ambientTransactionIsolation, transactionIsolation } from './connection-key.ts';

// The cases on MySQL run in pnpm test:mysql, which sets MARMEON_TEST_MYSQL_URL.

const isolationOf = (handle: Connection<any>) => transactionIsolation(handle as Transaction<any>);

describe.each(drivers)('the isolation level a transaction began with on %s', (driver) => {
  async function withConnections<R>(
    run: (connections: Connections) => Promise<R>,
    options: { poolMax?: number } = {},
  ): Promise<R> {
    const fresh = await freshDatabase(driver, { managed: false });
    const connections = new Connections({
      connections: { default: { ...fresh.options, ...options } as typeof fresh.options },
      root: '/',
      logger: silent,
    });

    try {
      return await run(connections);
    } finally {
      await connections.destroy();
      await fresh.drop();
    }
  }

  it('is the level given to connections.transaction(), for the ambient transaction, the trx and a nested transaction()', async () => {
    await withConnections(async (connections) => {
      await connections.transaction(
        async (trx: Transaction<any>) => {
          expect(ambientTransactionIsolation(connections, 'default')).toBe('read committed');
          expect(await isolationOf(trx)).toBe('read committed');
          await connections.transaction(async (inner: Transaction<any>) => {
            expect(ambientTransactionIsolation(connections, 'default')).toBe('read committed');
            expect(await isolationOf(inner)).toBe('read committed');
          });
        },
        { isolationLevel: 'read committed' },
      );
    });
  });

  it('is the level given to db.transaction().setIsolationLevel()', async () => {
    await withConnections(async (connections) => {
      await connections
        .get()
        .transaction()
        .setIsolationLevel('serializable')
        .execute(async (trx: Transaction<any>) => {
          expect(await isolationOf(trx)).toBe('serializable');
        });
    });
  });

  it('is undefined for a transaction begun without a level and outside any transaction', async () => {
    await withConnections(async (connections) => {
      expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
      await connections.transaction(async (trx: Transaction<any>) => {
        expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
        expect(await isolationOf(trx)).toBeUndefined();
      });
      expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
    });
  });

  it('does not carry the level of a finished transaction to the next one on the same physical connection', async () => {
    await withConnections(
      async (connections) => {
        await connections.transaction(
          async (trx: Transaction<any>) => {
            expect(await isolationOf(trx)).toBe('read committed');
          },
          { isolationLevel: 'read committed' },
        );
        await connections.transaction(async (trx: Transaction<any>) => {
          expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
          expect(await isolationOf(trx)).toBeUndefined();
        });
      },
      { poolMax: 1 },
    );
  });

  it('rejects an ended transaction', async () => {
    await withConnections(async (connections) => {
      const trx = await connections.get<any>().startTransaction().setIsolationLevel('read committed').execute();

      expect(await isolationOf(trx)).toBe('read committed');
      await trx.commit().execute();
      await expect(isolationOf(trx)).rejects.toThrow('Transaction is already committed');
    });
  });

  it('rejects a rolled back transaction', async () => {
    await withConnections(async (connections) => {
      const trx = await connections.get<any>().startTransaction().setIsolationLevel('read committed').execute();

      await trx.rollback().execute();
      await expect(isolationOf(trx)).rejects.toThrow('Transaction is already rolled back');
    });
  });

  it('is the level of the outermost transaction for a nested connections.transaction() that asks for none, and is refused when it asks for one', async () => {
    await withConnections(async (connections) => {
      await connections.transaction(
        async () => {
          await connections.transaction(async (inner: Transaction<any>) => {
            expect(await isolationOf(inner)).toBe('serializable');
            expect(ambientTransactionIsolation(connections, 'default')).toBe('serializable');
          });
          await expect(connections.transaction(async () => undefined, { isolationLevel: 'read committed' })).rejects.toThrow(
            'inside another transaction',
          );
        },
        { isolationLevel: 'serializable' },
      );
    });
  });

  it('reads the same level through a handle derived from the trx', async () => {
    await withConnections(async (connections) => {
      await connections.transaction(
        async (trx: Transaction<any>) => {
          const derived = trx.withPlugin({
            transformQuery: ({ node }: { node: unknown }) => node,
            transformResult: async ({ result }: { result: unknown }) => result,
          } as never);

          expect(await isolationOf(derived)).toBe('read committed');
          expect(await isolationOf(trx.withoutPlugins())).toBe('read committed');
        },
        { isolationLevel: 'read committed' },
      );
    });
  });

  it('answers per connection name: another connection without a transaction reads undefined', async () => {
    const fresh = await freshDatabase(driver, { managed: false });
    const connections = new Connections({
      connections: { default: fresh.options, other: fresh.options },
      root: '/',
      logger: silent,
    });

    try {
      await connections.transaction(
        async () => {
          expect(ambientTransactionIsolation(connections, 'default')).toBe('read committed');
          expect(ambientTransactionIsolation(connections, 'other')).toBeUndefined();
          expect(ambientTransactionIsolation(connections, 'missing')).toBeUndefined();
        },
        { isolationLevel: 'read committed' },
      );
    } finally {
      await connections.destroy();
      await fresh.drop();
    }
  });

  it.runIf(driver !== 'sqlite')(
    'does not show the level of one call chain to a transaction of another under isolate()',
    async () => {
      await withConnections(async (connections) => {
        const isolation = await connections.isolate();
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        let started!: () => void;
        const running = new Promise<void>((resolve) => (started = resolve));
        let checked!: () => void;
        const opened = new Promise<void>((resolve) => (checked = resolve));
        let ownSeen: unknown[] = [];
        const first = connections.transaction(
          async (trx: Transaction<any>) => {
            started();
            await opened;
            ownSeen = [await isolationOf(trx), ambientTransactionIsolation(connections, 'default')];
            await held;
          },
          { isolationLevel: 'read committed' },
        );

        try {
          await running;
          // A transaction of another call chain, begun without a level while the first still runs on the shared connection.
          const other = await connections.get<any>().startTransaction().execute();

          try {
            expect(await isolationOf(other)).toBeUndefined();
            checked();
            // The first chain still reads its own level while the other is open.
            await vi.waitFor(() => expect(ownSeen).toEqual(['read committed', 'read committed']));
          } finally {
            await other.rollback().execute();
          }
        } finally {
          checked();
          release();
          await first;
          await isolation.rollback();
        }
      });
    },
  );

  it('refuses a value that is no transaction with a TypeError', async () => {
    await withConnections(async (connections) => {
      await expect(isolationOf(connections.get())).rejects.toThrow(TypeError);
      await expect(isolationOf({} as never)).rejects.toThrow(TypeError);
    });
  });

  it('is undefined for a handle whose connection no Marmeon driver owns', async () => {
    const foreign = {
      isTransaction: true,
      getExecutor: () => ({ provideConnection: async (run: (connection: object) => Promise<unknown>) => run({}) }),
    };

    expect(await transactionIsolation(foreign as never)).toBeUndefined();
  });

  it('counts the level of the app’s outermost transaction under isolate(), and only while it is open', async () => {
    await withConnections(async (connections) => {
      const isolation = await connections.isolate();

      expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
      await connections.transaction(
        async (trx: Transaction<any>) => {
          expect(ambientTransactionIsolation(connections, 'default')).toBe('read committed');
          expect(await isolationOf(trx)).toBe('read committed');
        },
        { isolationLevel: 'read committed' },
      );
      expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
      await connections.transaction(async (trx: Transaction<any>) => {
        expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
        expect(await isolationOf(trx)).toBeUndefined();
      });
      await isolation.rollback();
      expect(ambientTransactionIsolation(connections, 'default')).toBeUndefined();
    });
  });
});

describe.runIf(MYSQL_URL)('the isolation level a transaction began with on MySQL', () => {
  it.each(['read committed', 'repeatable read', 'serializable'] as const)(
    'equals the level the server runs the %s transaction at',
    async (level) => {
      const { connections, close } = await freshConnections('mysql', { managed: false });

      try {
        await connections.transaction(
          async (trx: Transaction<any>) => {
            const { rows } = await sql<{
              level: string;
            }>`select isolation_level as level from performance_schema.events_transactions_current where thread_id = ps_current_thread_id()`.execute(
              trx,
            );

            expect(rows.map((row) => row.level.toLowerCase().replaceAll(' ', '-'))).toEqual([level.replaceAll(' ', '-')]);
            expect(await isolationOf(trx)).toBe(level);
          },
          { isolationLevel: level },
        );
      } finally {
        await close();
      }
    },
  );
});
