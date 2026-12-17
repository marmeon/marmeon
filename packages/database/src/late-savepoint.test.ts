import { AsyncResource } from 'node:async_hooks';
import { outsideTransaction, TransactionError, TransactionFinishedError } from '@marmeon/core';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { drivers, freshConnections, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import type { Tables } from './types.ts';
import { migratorConnection } from './migrator-connection.ts';
import { BESIDE_NESTED, CONCURRENT_LEVEL, LEVEL_TAKEN, OPEN_NESTED } from './driver.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

class Refused extends Error {}
// The savepoint of the empty db.transaction() and the late one of the nested transaction() share a name; the empty one's release lands on the late one.
const SERVER_WIRE = [
  'begin',
  'savepoint marmeon_savepoint_1',
  'savepoint marmeon_savepoint_1',
  'release savepoint marmeon_savepoint_1',
  'commit',
];

class Rollback extends Error {}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));

  return { promise, resolve };
};

const settle = (work: Promise<unknown>) =>
  work.then(
    () => ({ resolved: true as const, error: undefined }),
    (error: unknown) => ({ resolved: false as const, error }),
  );

/**
 * A nested transaction() that is still running when the one around it ends, or that begins after it ended, must neither report a commit
 * that did not happen, nor a D24 after a real commit, nor commit outside its transaction, nor end the isolation of a test.
 */
describe.each(drivers)('a nested transaction() that outlives the transaction around it, on %s', (driver) => {
  const serverDriver = driver !== 'sqlite';
  let connections: Connections;
  let close: () => Promise<void>;
  let warning: MockInstance<typeof process.emitWarning>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    await sql`create table late_notes (id integer primary key, label text not null)`.execute(connections.get());
    await sql`create table late_locks (id integer primary key)`.execute(connections.get());
    await sql`insert into late_locks values (1)`.execute(connections.get());
  });

  afterAll(async () => {
    await close();
  });

  beforeEach(async () => {
    warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    await sql`delete from late_notes`.execute(connections.get());
  });

  afterEach(() => {
    const leftOpen = warning.mock.calls.filter(
      (call: unknown[]) => (call[1] as { code?: string } | undefined)?.code === 'MARMEON_TRANSACTION_LEFT_OPEN',
    );

    vi.restoreAllMocks();
    expect(leftOpen).toEqual([]);
  });

  const labels = async (): Promise<string[]> => {
    const { rows } = await sql<{ label: string }>`select label from late_notes order by id`.execute(connections.get());

    return rows.map((row) => row.label);
  };
  const insert = (id: number, label = `row ${id}`) =>
    sql`insert into late_notes values (${id}, ${label})`.execute(connections.get());
  /** A transaction() that follows: the connection is usable, and the transaction commits. */
  const following = async (): Promise<void> => {
    await connections.transaction(async () => {
      await insert(100, 'following');
    });
    expect(await labels()).toContain('following');
  };

  /** The outer transaction returns (or throws `Rollback`) while a nested one that a rejected Promise.all() left behind is still running. */
  const left = async (finish: 'return' | 'throw', trailing = true) => {
    const innerStarted = deferred();
    const innerGate = deferred();
    let nested!: Promise<unknown>;
    const outer = settle(
      connections.transaction(async () => {
        await insert(1);
        try {
          await Promise.all([
            innerStarted.promise.then(() => {
              throw new Refused();
            }),
            (nested = connections.transaction(async () => {
              innerStarted.resolve();
              await insert(2);
              await innerGate.promise;
              if (trailing) await insert(3);
            })),
          ]);
        } catch {
          // The refusal of the first one: the nested transaction goes on running.
        }

        if (finish === 'throw') throw new Rollback();
      }),
    );
    const outcome = await outer;

    innerGate.resolve();

    return { outcome, nested: await settle(nested) };
  };

  /** Starts a transaction that holds the lock of `late_locks` row 1 until `release()` is called. */
  const holdLock = async (other: Connections) => {
    const held = deferred();
    const gate = deferred();
    const holding = other.transaction(async () => {
      await sql`select id from late_locks where id = 1 for update`.execute(other.get());
      held.resolve();
      await gate.promise;
    });

    await held.promise;

    return { release: gate.resolve, holding };
  };

  /** The nested transaction's savepoint is queued behind a statement that waits for a lock; the outer one returns, and its commit is queued before the lock frees. */
  const late = async () => {
    const other = new Connections({ connections: { default: connections.options() }, root: '/', logger: silent });

    const statements: string[] = [];
    const stopListening = connections.onQuery((query) => {
      if (/^(begin|savepoint|commit|rollback|release)/.test(query.sql)) statements.push(query.sql);
    });

    try {
      const lock = await holdLock(other);
      let nested!: Promise<unknown>;
      let blocked!: Promise<unknown>;
      const outer = await settle(
        connections.transaction(async () => {
          await insert(1);
          blocked = sql`select id from late_locks where id = 1 for update`.execute(connections.get());
          nested = connections.transaction(async () => {
            await insert(2);
          });
          nested.catch(() => {});
          await new Promise((resolve) => setImmediate(resolve));
          outsideTransaction(() => void setImmediate(() => lock.release()));
        }),
      );

      await blocked;
      await lock.holding;

      return { outer, nested: await settle(nested), statements };
    } finally {
      stopListening();
      await other.destroy();
    }
  };

  it('a transaction whose callback returns while a nested transaction() left behind by a rejected Promise.all() is still running commits nothing and rejects with D24; the nested one is refused', async () => {
    const { outcome, nested } = await left('return');

    expect(outcome.resolved).toBe(false);
    expect(outcome.error).toBeInstanceOf(TransactionError);
    expect((outcome.error as Error).message).toContain('D24');
    expect((outcome.error as Error).message).toContain(OPEN_NESTED);
    expect(nested.resolved).toBe(false);
    expect(nested.error).toBeInstanceOf(TransactionFinishedError);
    expect(await labels()).toEqual([]);
    await following();
  });

  /**
   * A nested transaction() Y that has written and waits, and beside it, in the outer callback's own call chain, Kysely's own transaction X.
   * Y ends after X was told: its rollback would take back what X reported committed.
   */
  const beside = async (y: 'throw' | 'return', kind: 'transaction' | 'startTransaction' = 'transaction') => {
    const failure = new Rollback();
    const yBegun = deferred();
    const yGo = deferred();
    let x!: Promise<unknown>;
    let nested!: Promise<unknown>;
    const statements: string[] = [];
    const stopListening = connections.onQuery((query) => {
      if (/^(begin|savepoint|commit|rollback|release)/.test(query.sql)) statements.push(query.sql);
    });
    const outer = settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        nested = connections.transaction(async () => {
          await insert(2, 'Y');
          yBegun.resolve();
          await yGo.promise;
          if (y === 'throw') throw failure;
        });
        await yBegun.promise;
        x =
          kind === 'transaction'
            ? connections
                .get()
                .transaction()
                .execute(async (trx) => {
                  await sql`insert into late_notes values (3, 'X')`.execute(trx);
                })
            : connections
                .get()
                .startTransaction()
                .execute()
                .then(async (trx) => {
                  await sql`insert into late_notes values (3, 'X')`.execute(trx);
                  await trx.commit().execute();
                });
        await settle(x);
        yGo.resolve();
        await settle(nested);
      }),
    );
    const outcome = await outer;

    stopListening();

    return { failure, outcome, x: await settle(x), nested: await settle(nested), statements };
  };

  it("a db.transaction() opened beside a running nested transaction() is refused before it sends anything, so the nested one's rollback takes back no reported commit", async () => {
    const { failure, outcome, x, nested, statements } = await beside('throw');

    expect(x.resolved).toBe(false);
    expect(x.error).toBeInstanceOf(TransactionError);
    expect((x.error as Error).message).toContain(BESIDE_NESTED);
    expect(nested.error).toBe(failure);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A']);
    // Only the outer level and Y's: X set no savepoint.
    expect(statements).toEqual([
      serverDriver ? 'begin' : 'begin immediate',
      'savepoint marmeon_savepoint_1',
      'rollback to savepoint marmeon_savepoint_1',
      'commit',
    ]);
    await following();
  });

  it('a db.transaction() opened beside a running nested transaction() that then commits is refused, and the outer one commits its own row and the nested one', async () => {
    const { outcome, x, nested } = await beside('return');

    expect((x.error as Error).message).toContain(BESIDE_NESTED);
    expect(nested.resolved).toBe(true);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A', 'Y']);
    await following();
  });

  it('a db.startTransaction() opened beside a running nested transaction() is refused as well', async () => {
    const { failure, outcome, x, nested } = await beside('throw', 'startTransaction');

    expect(x.error).toBeInstanceOf(TransactionError);
    expect((x.error as Error).message).toContain(BESIDE_NESTED);
    expect(nested.error).toBe(failure);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A']);
    await following();
  });

  /**
   * A connection handle kept from the outer callback (O) or from a nested transaction() (Y), whose transaction is begun inside outsideTransaction()
   * stepped out of O (beside Y) or of Y (inside it). What counts is the transaction the call chain stepped out of, not where the handle was taken.
   * Beside Y, Y throws once X was told; inside it, Y commits. `nowhere`: begun beside Y from a call chain bound before any transaction, so it
   * holds no transaction and stepped out of none.
   */
  const kept = async (takenIn: 'O' | 'Y', usedFrom: 'O' | 'Y' | 'nowhere') => {
    const unbound = AsyncResource.bind(<T>(work: () => T): T => work());
    const failure = new Rollback();
    const begun = deferred();
    const go = deferred();
    let handle!: Kysely<Tables>;
    let x!: Promise<unknown>;
    let nested!: Promise<unknown>;
    const begin = () =>
      (usedFrom === 'nowhere' ? unbound : outsideTransaction)(() =>
        handle.transaction().execute(async (trx) => {
          await sql`insert into late_notes values (3, 'X')`.execute(trx);
        }),
      );
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        await connections
          .get()
          .connection()
          .execute(async (outer) => {
            nested = connections.transaction(async () => {
              await connections
                .get()
                .connection()
                .execute(async (inner) => {
                  await insert(2, 'Y');
                  handle = takenIn === 'O' ? outer : inner;
                  begun.resolve();
                  if (usedFrom === 'Y') await settle((x = begin()));
                  await go.promise;
                });
              if (usedFrom !== 'Y') throw failure;
            });
            await begun.promise;
            if (usedFrom !== 'Y') await settle((x = begin()));
            go.resolve();
            await settle(nested);
          });
      }),
    );

    return { failure, outcome, x: await settle(x), nested: await settle(nested) };
  };

  it.each(['O', 'Y'] as const)(
    'a transaction of a connection kept from %s, begun inside outsideTransaction() stepped out of the outer callback beside a running nested transaction(), is refused',
    async (takenIn) => {
      const { failure, outcome, x, nested } = await kept(takenIn, 'O');

      expect(x.error).toBeInstanceOf(TransactionError);
      expect((x.error as Error).message).toContain(BESIDE_NESTED);
      expect(nested.error).toBe(failure);
      expect(outcome.resolved).toBe(true);
      expect(await labels()).toEqual(['A']);
      await following();
    },
  );

  it('a transaction of a connection kept from a nested transaction(), begun beside it from a call chain that holds no transaction and stepped out of none, is refused', async () => {
    const { failure, outcome, x, nested } = await kept('Y', 'nowhere');

    expect(x.error).toBeInstanceOf(TransactionError);
    expect((x.error as Error).message).toContain(BESIDE_NESTED);
    expect(nested.error).toBe(failure);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A']);
    await following();
  });

  it.each(['O', 'Y'] as const)(
    'a transaction of a connection kept from %s, begun inside outsideTransaction() stepped out of the nested transaction(), belongs to it and commits with it',
    async (takenIn) => {
      const { outcome, x, nested } = await kept(takenIn, 'Y');

      expect(x.error).toBeUndefined();
      expect(nested.resolved).toBe(true);
      expect(outcome.resolved).toBe(true);
      expect(await labels()).toEqual(['A', 'Y', 'X']);
      await following();
    },
  );

  it("a db.transaction() opened inside a nested transaction()'s own callback belongs to it, and commits with it", async () => {
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        await connections.transaction(async () => {
          await insert(2, 'Y');
          await connections
            .get()
            .transaction()
            .execute(async (trx) => {
              await sql`insert into late_notes values (3, 'X')`.execute(trx);
            });
        });
      }),
    );

    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A', 'Y', 'X']);
    await following();
  });

  it("a db.transaction() opened inside a nested transaction() beside that one's own running nested transaction() is refused", async () => {
    const failure = new Rollback();
    const begun = deferred();
    const go = deferred();
    let x!: Promise<unknown>;
    let inner!: Promise<unknown>;
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        await connections.transaction(async () => {
          await insert(2, 'Y');
          inner = connections.transaction(async () => {
            await insert(3, 'Y2');
            begun.resolve();
            await go.promise;
            throw failure;
          });
          await begun.promise;
          x = connections
            .get()
            .transaction()
            .execute(async (trx) => {
              await sql`insert into late_notes values (4, 'X')`.execute(trx);
            });
          await settle(x);
          go.resolve();
          await settle(inner);
        });
      }),
    );

    expect((await settle(x)).error).toBeInstanceOf(TransactionError);
    expect(((await settle(x)).error as Error).message).toContain(BESIDE_NESTED);
    expect((await settle(inner)).error).toBe(failure);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A', 'Y']);
    await following();
  });

  it('a db.transaction() inside a nested transaction() whose level the rollback of that one took is refused at its commit with D24, and keeps nothing', async () => {
    const failure = new Rollback();
    const written = deferred();
    const go = deferred();
    let x!: Promise<unknown>;
    let nested!: Promise<unknown>;
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        nested = connections.transaction(async () => {
          await insert(2, 'Y');
          // Not awaited: Y throws while X runs in its level.
          x = connections
            .get()
            .transaction()
            .execute(async (trx) => {
              await sql`insert into late_notes values (3, 'X')`.execute(trx);
              written.resolve();
              await go.promise;
            });
          await written.promise;
          throw failure;
        });
        await settle(nested);
        go.resolve();
        await settle(x);
      }),
    );
    const refused = await settle(x);

    expect((await settle(nested)).error).toBe(failure);
    expect(refused.error).toBeInstanceOf(TransactionError);
    expect((refused.error as Error).message).toContain('D24');
    expect((refused.error as Error).message).toContain(LEVEL_TAKEN);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A']);
    await following();
  });

  it('a nested transaction() that has no statement left when its outer one ended is refused at its own commit, and nothing is committed', async () => {
    const { outcome, nested } = await left('return', false);

    expect(outcome.error).toBeInstanceOf(TransactionError);
    expect((outcome.error as Error).message).toContain(OPEN_NESTED);
    expect(nested.resolved).toBe(false);
    expect(nested.error).toBeInstanceOf(TransactionFinishedError);
    expect(await labels()).toEqual([]);
    await following();
  });

  it('a nested transaction() whose savepoint lands after a db.transaction() beside it began and ended is refused, and nothing of it is committed', async () => {
    const failure = new Rollback();
    let nested!: Promise<unknown>;
    let mid!: Promise<unknown>;
    const statements: string[] = [];
    const stopListening = connections.onQuery((query) => {
      if (/^(begin|savepoint|commit|rollback|release)/.test(query.sql)) statements.push(query.sql);
    });
    const outer = await settle(
      connections.transaction(async () => {
        await insert(1, 'base');
        // Not awaited: the empty transaction and the nested one reach the connection together.
        const empty = connections
          .get()
          .transaction()
          .execute(async () => {});

        mid = insert(2, 'A-mid');
        nested = connections.transaction(async () => {
          await insert(3, 'N');
          throw failure;
        });
        await Promise.allSettled([empty, mid, nested]);
      }),
    );
    const refusal = await settle(nested);

    stopListening();
    // The nested one never started: its row is not committed, and A-mid is not undone while the outer reports a commit.
    expect(await labels()).toEqual(['base', 'A-mid']);
    if (serverDriver) expect(statements).toEqual(SERVER_WIRE);
    expect(await settle(mid)).toMatchObject({ resolved: true });
    expect(outer.resolved).toBe(true);
    expect(refusal.resolved).toBe(false);
    expect(refusal.error).toBeInstanceOf(TransactionError);
    expect((refusal.error as Error).message).toContain(CONCURRENT_LEVEL);
    await following();
  });

  it.runIf(serverDriver)(
    'a nested transaction() whose savepoint completes after the outer commit leaves the commit standing: no D24, nothing of the nested one',
    async () => {
      const { outer, nested, statements } = await late();

      // The savepoint was sent and completed after the commit was queued: the refusal comes from the driver's check after it, not from the wait to join.
      expect(statements).toEqual(['begin', 'savepoint marmeon_savepoint_1', 'commit']);
      expect(outer.error).toBeUndefined();
      expect(outer.resolved).toBe(true);
      expect(nested.resolved).toBe(false);
      expect(nested.error).toBeInstanceOf(TransactionFinishedError);
      expect((nested.error as Error).message).toContain('was committed');
      expect(await labels()).toEqual(['row 1']);
      await following();
    },
    20_000,
  );

  it.runIf(serverDriver)(
    "under isolate(), a transaction of the migrator's connection inside transaction() that fails rolls back its own level, not the one of the transaction()",
    async () => {
      const isolation = await connections.isolate();

      try {
        const outcome = await settle(
          connections.transaction(async () => {
            await insert(1, 'outer');
            await settle(
              migratorConnection(connections)
                .transaction()
                .execute(async () => {
                  throw new Refused();
                }),
            );
            await insert(2, 'after');
          }),
        );

        expect(outcome.resolved).toBe(true);
        expect(await labels()).toEqual(['outer', 'after']);
      } finally {
        await isolation.rollback();
      }

      expect(await labels()).toEqual([]);
    },
  );

  it.runIf(driver === 'pgsql')(
    "under isolate(), a failed release of a migrator's transaction inside transaction() leaves its level to the rollback of the migrator's transaction, not the one of the transaction()",
    async () => {
      const isolation = await connections.isolate();

      try {
        const outcome = await settle(
          connections.transaction(async () => {
            await insert(1, 'outer');
            const migration = await settle(
              migratorConnection(connections)
                .transaction()
                .execute(async (trx) => {
                  await sql`insert into late_notes values (2, 'm')`.execute(trx);
                  // Not awaited: it fails after the callback returned, so the release of the level meets the aborted transaction.
                  void sql`insert into late_notes values (2, 'dup')`.execute(trx).catch(() => {});
                }),
            );

            expect(migration.error).toBeInstanceOf(TransactionError);
            expect((migration.error as Error).message).toContain('D24');
            await insert(3, 'after');
          }),
        );

        expect(outcome.resolved).toBe(true);
        expect(await labels()).toEqual(['outer', 'after']);
      } finally {
        await isolation.rollback();
      }
    },
  );

  it.runIf(driver === 'pgsql')(
    'a nested transaction() whose savepoint was released by hand cannot roll back, and the outer one reports the failed rollback, not an abort',
    async () => {
      const nested: { error?: unknown } = {};
      const outer = await settle(
        connections.transaction(async () => {
          await insert(1, 'outer');
          nested.error = (
            await settle(
              connections.transaction(async () => {
                await sql`release savepoint marmeon_savepoint_1`.execute(connections.get());
                throw new Refused();
              }),
            )
          ).error;
        }),
      );

      expect(nested.error).toBeDefined();
      expect(outer.resolved).toBe(false);
      expect(outer.error).toBeInstanceOf(TransactionError);
      expect((outer.error as Error).message).toContain('rollback of a transaction nested in this one failed');
      expect(await labels()).toEqual([]);
      await following();
    },
  );

  it('under isolate(), a nested transaction() that outlives its outer one leaves the test transaction open', async () => {
    const isolation = await connections.isolate();

    await connections.transaction(async () => {
      await insert(50, 'before');
    });
    const returned = await left('return');

    expect(returned.outcome.error).toBeInstanceOf(TransactionError);
    expect(await labels()).toEqual(['before']);
    const thrown = await left('throw');

    expect(thrown.outcome.error).toBeInstanceOf(Rollback);
    expect(await labels()).toEqual(['before']);
    if (serverDriver) {
      const behind = await late();

      expect(behind.outer.resolved).toBe(true);
      expect(behind.nested.error).toBeInstanceOf(TransactionFinishedError);
      expect(await labels()).toEqual(['row 1', 'before']);
    }

    await following();
    await expect(isolation.rollback()).resolves.toEqual({ ended: false });
    expect(await labels()).toEqual([]);
  }, 30_000);
});
