import { sql } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { drivers, freshConnections, freshDatabase, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import { TransactionFinishedError, type Connection, type Transaction } from './index.ts';
import { ambientConnectionKey, transactionConnectionKey } from './connection-key.ts';
import { heldConnection } from './handle-guard.ts';

/** The key of a handle: the tests also pass what is no transaction, to see it refused. */
const keyOf = (handle: Connection<any>) => transactionConnectionKey(handle as Transaction<any>);

// The cases on MySQL run in pnpm test:mysql, which sets MARMEON_TEST_MYSQL_URL.

const noPlugin = {
  transformQuery: ({ node }: { node: unknown }) => node,
  transformResult: async ({ result }: { result: unknown }) => result,
};

async function schemaOf(db: Connection<any>, driver: (typeof drivers)[number]): Promise<string> {
  if (driver === 'sqlite') return 'main';
  const { rows } = await sql<{
    name: string;
  }>`${sql.raw(driver === 'pgsql' ? 'select current_schema()' : 'select database()')} as name`.execute(db);

  return rows[0]!.name;
}

describe.each(drivers)('the connection key of a transaction on %s', (driver) => {
  async function withConnections<R>(
    run: (connections: Awaited<ReturnType<typeof freshConnections>>['connections']) => Promise<R>,
  ): Promise<R> {
    const { connections, close } = await freshConnections(driver, { managed: false });

    try {
      return await run(connections);
    } finally {
      await close();
    }
  }

  const derivations = async (trx: Connection<any>) => {
    const schema = await schemaOf(trx, driver);

    return [
      trx,
      trx.withSchema(schema),
      trx.withPlugin(noPlugin as never),
      trx.withoutPlugins(),
      trx.withTables(),
    ] as Connection<any>[];
  };

  it('is one for the transaction and every handle derived from it', async () => {
    await withConnections(async (connections) => {
      await connections
        .get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          const keys = await Promise.all((await derivations(trx)).map((handle) => keyOf(handle)));

          expect(new Set(keys).size).toBe(1);
        });
    });
  });

  it('tells the connection of a handle while something runs on it, also of what was derived from it since', async () => {
    await withConnections(async (connections) => {
      const db = connections.get<any>();
      const trx = await db.startTransaction().execute();
      const { promise, resolve } = Promise.withResolvers<void>();
      const point = await trx.savepoint('a').execute();
      const derived = [...(await derivations(trx)), point, point.withTables()];
      const running = trx.getExecutor().provideConnection(() => promise);

      try {
        const told = derived.map((handle) => heldConnection(handle));

        expect(told[0]).toBeDefined();
        expect(new Set(told).size).toBe(1);
      } finally {
        resolve();
        await running;
        await trx.rollback().execute();
      }

      expect(heldConnection(trx)).toBeUndefined();
    });
  });

  it('tells the connection of a handle that ran nothing yet, and takes none for the connection of the app', async () => {
    await withConnections(async (connections) => {
      const db = connections.get<any>();

      const asked = vi.spyOn(db.getExecutor(), 'provideConnection');

      expect(heldConnection(db)).toBeUndefined();
      expect(asked).not.toHaveBeenCalled();
      asked.mockRestore();
      await db.connection().execute(async (one) => {
        const own = heldConnection(one);

        expect(own).toBeDefined();
        await one.transaction().execute(async (trx) => expect(heldConnection(trx)).toBe(own));
      });
    });
  });

  it('is one for a transaction started by hand and its derived handles', async () => {
    await withConnections(async (connections) => {
      const trx = await connections.get<any>().startTransaction().execute();

      try {
        const keys = await Promise.all((await derivations(trx)).map((handle) => keyOf(handle)));

        expect(new Set(keys).size).toBe(1);
      } finally {
        await trx.rollback().execute();
      }
    });
  });

  it('is the one of the outer transaction for a nested connections.transaction() and for a transaction of Kysely inside it', async () => {
    await withConnections(async (connections) => {
      await connections.transaction(async (outer: Transaction<any>) => {
        const outerKey = await keyOf(outer);

        await connections.transaction(async (inner: Transaction<any>) => {
          expect(await keyOf(inner)).toBe(outerKey);
          await connections
            .get()
            .transaction()
            .execute(async (own: Transaction<any>) => {
              expect(await keyOf(own)).toBe(outerKey);
            });
        });
      });
    });
  });

  it.runIf(driver !== 'sqlite')('differs for two transactions open at the same time on two connections of the pool', async () => {
    await withConnections(async (connections) => {
      const first = await connections.get<any>().startTransaction().execute();
      const second = await connections.get<any>().startTransaction().execute();

      try {
        await sql`select 1`.execute(first);
        await sql`select 1`.execute(second);
        expect(await keyOf(first)).not.toBe(await keyOf(second));
      } finally {
        await first.rollback().execute();
        await second.rollback().execute();
      }
    });
  });

  it('returns the same promise for repeated calls on one handle: the order of what chains on it relies on it', async () => {
    await withConnections(async (connections) => {
      await connections
        .get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          const first = keyOf(trx);

          expect(keyOf(trx)).toBe(first);
          await first;
          expect(keyOf(trx)).toBe(first);
        });
    });
  });

  it('refuses a connection that is no transaction before it asks the executor for anything', async () => {
    await withConnections(async (connections) => {
      const db = connections.get();
      const provide = vi.spyOn(db.getExecutor(), 'provideConnection');

      await expect(keyOf(db)).rejects.toThrow(TypeError);
      expect(provide).not.toHaveBeenCalled();
      const stub = { isTransaction: false, getExecutor: vi.fn() };

      await expect(keyOf(stub as never)).rejects.toThrow(TypeError);
      expect(stub.getExecutor).not.toHaveBeenCalled();
    });
  });

  it('refuses what hands out no connection, as a rejection', async () => {
    const stubs = [
      { isTransaction: true },
      { isTransaction: true, getExecutor: () => undefined },
      { isTransaction: true, getExecutor: () => ({}) },
      { isTransaction: true, getExecutor: () => ({ provideConnection: async () => undefined }) },
    ];

    for (const stub of stubs) {
      let promise: Promise<object> | undefined;

      expect(() => (promise = keyOf(stub as never))).not.toThrow();
      await expect(promise).rejects.toThrow(TypeError);
    }

    for (const nothing of [null, undefined]) {
      let promise: Promise<object> | undefined;

      expect(() => (promise = keyOf(nothing as never))).not.toThrow();
      await expect(promise).rejects.toThrow(TypeError);
    }
  });

  it('rejects, without throwing, for a transaction that ended, and does not keep the refusal', async () => {
    await withConnections(async (connections) => {
      let saved!: Connection<any>;

      await connections
        .get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          saved = trx;
        });
      let first: Promise<object> | undefined;

      expect(() => (first = keyOf(saved))).not.toThrow();
      await expect(first).rejects.toThrow(/already committed/);
      const second = keyOf(saved);

      expect(second).not.toBe(first);
      await expect(second).rejects.toThrow(/already committed/);
    });
  });

  it('refuses a handle that got its key while open, once its transaction ended, as a new rejection', async () => {
    await withConnections(async (connections) => {
      let saved!: Connection<any>;
      let before!: Promise<object>;

      await connections
        .get()
        .transaction()
        .execute(async (trx: Transaction<any>) => {
          saved = trx;
          before = keyOf(trx);
          await before;
        });
      let after: Promise<object> | undefined;

      expect(() => (after = keyOf(saved))).not.toThrow();
      expect(after).not.toBe(before);
      await expect(after).rejects.toThrow(/already committed/);
    });
  });

  it('gives the next transaction on the same connection a key of its own, so that what the one before left behind does not wait in its line', async () => {
    const fresh = await freshDatabase(driver, { managed: false });
    // One connection in the pool: the next transaction is on the same one.
    const connections = new Connections({
      connections: { default: fresh.options.driver === 'sqlite' ? fresh.options : { ...fresh.options, poolMax: 1 } },
      root: '/',
      logger: silent,
    });

    try {
      const keys: object[] = [];

      for (let round = 0; round < 3; round += 1)
        await connections
          .get()
          .transaction()
          .execute(async (trx: Transaction<any>) => {
            keys.push(await keyOf(trx));
          });
      expect(new Set(keys).size).toBe(3);
      // Inside one transaction, and a savepoint of it, the key is one.
      await connections.transaction(async (outer: Transaction<any>) => {
        const key = await keyOf(outer);

        await connections.transaction(async (inner: Transaction<any>) => {
          expect(await keyOf(inner)).toBe(key);
        });
        expect(await keyOf(outer)).toBe(key);
      });
    } finally {
      await connections.destroy();
      await fresh.drop();
    }
  });

  describe('ambientConnectionKey: the key of the transaction of the call chain', () => {
    it('is the key of the transaction, of a handle derived from it, and of nothing else', async () => {
      await withConnections(async (connections) => {
        await connections.transaction(async (trx: Transaction<any>) => {
          const ambient = ambientConnectionKey(connections, 'default');

          expect(ambient).toBeDefined();
          expect(ambient).toBe(await keyOf(trx));
          expect(ambient).toBe(await keyOf(trx.withSchema(await schemaOf(trx, driver))));
        });
      });
    });

    it('is the one of the outer transaction inside a nested connections.transaction(), and the key of the inner trx', async () => {
      await withConnections(async (connections) => {
        await connections.transaction(async (outer: Transaction<any>) => {
          const outerKey = ambientConnectionKey(connections, 'default');

          await connections.transaction(async (inner: Transaction<any>) => {
            expect(ambientConnectionKey(connections, 'default')).toBe(outerKey);
            expect(await keyOf(inner)).toBe(outerKey);
          });
          expect(await keyOf(outer)).toBe(outerKey);
        });
      });
    });

    it('is undefined outside a transaction', async () => {
      await withConnections(async (connections) => {
        expect(ambientConnectionKey(connections, 'default')).toBeUndefined();
        await connections.transaction(async () => {});
        expect(ambientConnectionKey(connections, 'default')).toBeUndefined();
      });
    });

    it('is another key for the next transaction on the same connection', async () => {
      const fresh = await freshDatabase(driver, { managed: false });
      // One connection in the pool: the next transaction is on the same one.
      const connections = new Connections({
        connections: { default: fresh.options.driver === 'sqlite' ? fresh.options : { ...fresh.options, poolMax: 1 } },
        root: '/',
        logger: silent,
      });

      try {
        const keys: (object | undefined)[] = [];

        for (let round = 0; round < 2; round += 1)
          await connections.transaction(async () => {
            keys.push(ambientConnectionKey(connections, 'default'));
          });
        expect(keys[0]).toBeDefined();
        expect(keys[1]).toBeDefined();
        expect(keys[1]).not.toBe(keys[0]);
      } finally {
        await connections.destroy();
        await fresh.drop();
      }
    });

    it.runIf(driver !== 'sqlite')('differs for two outer transactions open at the same time', async () => {
      await withConnections(async (connections) => {
        let release!: () => void;
        const open = new Promise<void>((resolve) => (release = resolve));
        const keyInside = () =>
          new Promise<object | undefined>((resolve, reject) => {
            connections
              .transaction(async (trx) => {
                await sql`select 1`.execute(trx);
                resolve(ambientConnectionKey(connections, 'default'));
                await open;
              })
              .catch(reject);
          });
        const first = keyInside();
        const second = keyInside();
        const keys = await Promise.all([first, second]);

        release();
        expect(keys[0]).toBeDefined();
        expect(keys[1]).toBeDefined();
        expect(keys[0]).not.toBe(keys[1]);
      });
    });

    it('throws TransactionFinishedError in a call chain that resumes after its transaction finished', async () => {
      await withConnections(async (connections) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let later!: Promise<unknown>;

        await connections.transaction(async () => {
          later = gate.then(() => ambientConnectionKey(connections, 'default'));
        });
        release();
        await expect(later).rejects.toBeInstanceOf(TransactionFinishedError);
      });
    });

    it('throws a TypeError naming the missing connection when the frame holds no connection', () => {
      const frame = (resource: unknown) => {
        const found = () => ({ resource }) as never;

        return { openTransactionFrame: found };
      };

      expect(() => ambientConnectionKey(frame(undefined), 'default')).toThrow(/has no connection yet/);
      expect(() => ambientConnectionKey(frame('x'), 'default')).toThrow(/has no connection yet/);
      expect(() => ambientConnectionKey(frame(null), 'default')).toThrow(/has no connection yet/);
    });

    it('asks the frame of its own connection name', async () => {
      const fresh = await freshDatabase(driver, { managed: false });
      const connections = new Connections({
        connections: { default: fresh.options, other: fresh.options },
        root: '/',
        logger: silent,
      });

      try {
        await connections.transaction(
          async (trx: Transaction<any>) => {
            expect(ambientConnectionKey(connections, 'default')).toBeUndefined();
            expect(ambientConnectionKey(connections, 'other')).toBe(await keyOf(trx));
          },
          { connection: 'other' },
        );
        await connections.transaction(async (trx: Transaction<any>) => {
          expect(ambientConnectionKey(connections, 'other')).toBeUndefined();
          expect(ambientConnectionKey(connections, 'default')).toBe(await keyOf(trx));
        });
      } finally {
        await connections.destroy();
        await fresh.drop();
      }
    });

    it('throws TransactionFinishedError in a transaction of another connection that outlives the transaction it was started in', async () => {
      const first = await freshDatabase(driver, { managed: false });
      const second = await freshDatabase(driver, { managed: false });
      const connections = new Connections({
        connections: { default: first.options, other: second.options },
        root: '/',
        logger: silent,
      });

      try {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let inner!: Promise<unknown>;

        await connections.transaction(async () => {
          inner = connections.transaction(
            async () => {
              await gate;

              return ambientConnectionKey(connections, 'default');
            },
            { connection: 'other' },
          );
          inner.catch(() => {});
        });
        release();
        await expect(inner).rejects.toBeInstanceOf(TransactionFinishedError);
      } finally {
        await connections.destroy();
        await first.drop();
        await second.drop();
      }
    });

    // node:sqlite runs statements synchronously, so the window between the final release and the end of the frame is a fixed number of microtasks;
    // on Postgres and MySQL a poll that waits for the event loop misses it.
    it.runIf(driver === 'sqlite')(
      'gives the next transaction on the connection a key of its own, also when a call chain of the last one asks after its commit',
      async () => {
        await withConnections(async (connections) => {
          const staleKeys: object[] = [];
          let stop = false;

          await connections.transaction(async () => {
            void (async () => {
              await Promise.resolve();
              while (!stop) {
                for (let tick = 0; tick < 50; tick += 1) {
                  try {
                    const key = ambientConnectionKey(connections, 'default');

                    if (key !== undefined) staleKeys.push(key);
                  } catch {
                    stop = true;

                    return;
                  }

                  await Promise.resolve();
                }

                await new Promise((resolve) => setImmediate(resolve));
              }
            })();

            await sql`select 1`.execute(connections.get());
          });
          let next: object | undefined;

          await connections.transaction(async () => {
            next = ambientConnectionKey(connections, 'default');
          });
          stop = true;
          expect(next).toBeDefined();
          expect(staleKeys).not.toContain(next);
        });
      },
    );
  });
});
