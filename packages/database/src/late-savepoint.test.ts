import { AsyncResource } from 'node:async_hooks';
import { afterCommit, outsideTransaction, TransactionError, TransactionFinishedError } from '@marmeon/core';
import { DummyDriver, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { drivers, freshConnections, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import type { Tables } from './types.ts';
import { withinTransactionLevel } from './transaction-level.ts';
import { migratorConnection } from './migrator-connection.ts';
import {
  BESIDE_DB_TRANSACTION,
  BESIDE_NESTED,
  BESIDE_STATEMENT,
  CONCURRENT_LEVEL,
  LEVEL_TAKEN,
  OPEN_NESTED,
  SAVEPOINT_BESIDE,
} from './driver.ts';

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
   * A nested transaction() Y that has written and waits, and beside it, in the outer callback's own call chain, a plain statement: the insert of
   * 'X' or a select. Y ends after the statement was sent: it would have run inside Y's savepoint.
   */
  const besideStatement = async (y: 'throw' | 'return', statement: 'insert' | 'select') => {
    const failure = new Rollback();
    const yBegun = deferred();
    const yGo = deferred();
    let nested!: Promise<unknown>;
    let sent!: { resolved: boolean; error: unknown };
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
        sent = await settle(
          statement === 'insert'
            ? sql`insert into late_notes values (3, 'X')`.execute(connections.get())
            : sql`select label from late_notes`.execute(connections.get()),
        );
        yGo.resolve();
        await settle(nested);
      }),
    );
    const outcome = await outer;

    return { failure, outcome, sent, nested: await settle(nested) };
  };

  it("a statement sent beside a running nested transaction() is refused before it is sent, so the nested one's rollback takes back no reported write", async () => {
    const { failure, outcome, sent, nested } = await besideStatement('throw', 'insert');

    expect(sent.resolved).toBe(false);
    expect(sent.error).toBeInstanceOf(TransactionError);
    expect((sent.error as Error).message).toContain(BESIDE_STATEMENT);
    expect(nested.error).toBe(failure);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A']);
    await following();
  });

  it('a statement sent beside a running nested transaction() that then commits is refused as well, and the outer one commits its own row and the nested one', async () => {
    const { outcome, sent, nested } = await besideStatement('return', 'insert');

    expect((sent.error as Error).message).toContain(BESIDE_STATEMENT);
    expect(nested.resolved).toBe(true);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A', 'Y']);
    await following();
  });

  it("a select sent beside a running nested transaction() is refused too: it would read the nested level's rows that its rollback takes back", async () => {
    const { outcome, sent, nested } = await besideStatement('throw', 'select');

    expect(sent.resolved).toBe(false);
    expect(sent.error).toBeInstanceOf(TransactionError);
    expect((sent.error as Error).message).toContain(BESIDE_STATEMENT);
    expect(nested.resolved).toBe(false);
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

  /**
   * O = a transaction() that wrote A; X = a db.transaction() of O that wrote X and waits; E = an entry started in O's call chain once X wrote,
   * outside X's callback. X's rollback takes back what a level set above its savepoint wrote, after that level reported its commit.
   */
  const besideRunning = async (x: 'throw' | 'return', entry: 'transaction' | 'db.transaction' | 'startTransaction') => {
    const failure = new Rollback();
    const xWrote = deferred();
    const xGo = deferred();
    const flags: string[] = [];
    let xRun!: Promise<unknown>;
    let e!: Promise<unknown>;
    const statements: string[] = [];
    const stopListening = connections.onQuery((query) => {
      if (/^(begin|savepoint|commit|rollback|release)/.test(query.sql)) statements.push(query.sql);
    });
    const outer = settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        xRun = connections
          .get()
          .transaction()
          .execute(async (trx) => {
            await sql`insert into late_notes values (3, 'X')`.execute(trx);
            xWrote.resolve();
            await xGo.promise;
            if (x === 'throw') throw failure;
          });
        await xWrote.promise;
        e =
          entry === 'transaction'
            ? connections.transaction(async () => {
                await insert(2, 'Y');
                await afterCommit(() => void flags.push('after commit'));
              })
            : entry === 'db.transaction'
              ? connections
                  .get()
                  .transaction()
                  .execute(async (trx) => {
                    await sql`insert into late_notes values (2, 'Y')`.execute(trx);
                  })
              : connections
                  .get()
                  .startTransaction()
                  .execute()
                  .then(async (trx) => {
                    await sql`insert into late_notes values (2, 'Y')`.execute(trx);
                    await trx.commit().execute();
                  });
        const entered = await settle(e);

        xGo.resolve();
        await settle(xRun);

        return entered;
      }),
    );
    const outcome = await outer;

    stopListening();

    return { failure, outcome, x: await settle(xRun), e: await settle(e), flags, statements };
  };

  it('a transaction() started beside a running db.transaction() is refused, so the rollback of the db.transaction() takes back no reported commit', async () => {
    const { failure, outcome, x, e, flags, statements } = await besideRunning('throw', 'transaction');

    expect(e.resolved).toBe(false);
    expect(e.error).toBeInstanceOf(TransactionError);
    expect((e.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
    expect(flags).toEqual([]);
    expect(x.error).toBe(failure);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A']);
    // The entry sent nothing: the outer level, the savepoint of X, its rollback and the commit.
    expect(statements).toEqual([
      serverDriver ? 'begin' : 'begin immediate',
      'savepoint marmeon_savepoint_1',
      'rollback to savepoint marmeon_savepoint_1',
      'commit',
    ]);
    await following();
  });

  it('a transaction() started beside a running db.transaction() that then returns is refused, and the db.transaction() commits', async () => {
    const { e, x, outcome, flags } = await besideRunning('return', 'transaction');

    expect((e.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
    expect(flags).toEqual([]);
    expect(x.resolved).toBe(true);
    expect(outcome.resolved).toBe(true);
    expect(await labels()).toEqual(['A', 'X']);
    await following();
  });

  it.each(['db.transaction', 'startTransaction'] as const)(
    'a %s started beside a running db.transaction() is refused the same way',
    async (entry) => {
      const { failure, e, x, outcome } = await besideRunning('throw', entry);

      expect(e.error).toBeInstanceOf(TransactionError);
      expect((e.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
      expect(x.error).toBe(failure);
      expect(outcome.resolved).toBe(true);
      expect(await labels()).toEqual(['A']);
      await following();
    },
  );

  it('a transaction(), a db.transaction() and a db.startTransaction() started inside the callback of a running db.transaction() belong to it', async () => {
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        await connections
          .get()
          .transaction()
          .execute(async (trx) => {
            await sql`insert into late_notes values (2, 'X')`.execute(trx);
            await connections.transaction(async () => {
              await insert(3, 'nested');
            });
            await connections
              .get()
              .transaction()
              .execute(async (inner) => {
                await sql`insert into late_notes values (4, 'db')`.execute(inner);
              });

            const started = await connections.get().startTransaction().execute();

            await sql`insert into late_notes values (5, 'start')`.execute(started);
            await started.commit().execute();
          });
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(await labels()).toEqual(['A', 'X', 'nested', 'db', 'start']);
    await following();
  });

  it('a db.transaction() inside a transaction() that runs inside the callback of a running db.transaction() belongs to it: the mark survives a frame between', async () => {
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        await connections
          .get()
          .transaction()
          .execute(async () => {
            await connections.transaction(async () => {
              await connections
                .get()
                .transaction()
                .execute(async (trx) => {
                  await sql`insert into late_notes values (2, 'deep')`.execute(trx);
                });
            });
          });
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(await labels()).toEqual(['A', 'deep']);
    await following();
  });

  it('inside the callback of a running db.transaction(), an entry beside that db.transaction() own running second one is refused: the highest running one is judged', async () => {
    const x2Wrote = deferred();
    const x2Go = deferred();
    let x2!: Promise<unknown>;
    let second!: Promise<unknown>;
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        await connections
          .get()
          .transaction()
          .execute(async () => {
            x2 = connections
              .get()
              .transaction()
              .execute(async (trx) => {
                await sql`insert into late_notes values (2, 'X2')`.execute(trx);
                x2Wrote.resolve();
                await x2Go.promise;
              });
            await x2Wrote.promise;
            second = connections.transaction(async () => {
              await insert(3, 'Y');
            });
            await settle(second);
            x2Go.resolve();
            await settle(x2);
          });
      }),
    );
    const refused = await settle(second);

    expect(outcome.resolved).toBe(true);
    expect(refused.error).toBeInstanceOf(TransactionError);
    expect((refused.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
    expect(await labels()).toEqual(['A', 'X2']);
    await following();
  });

  it('a transaction() beside a db.transaction() begun on a kept db.connection() handle is refused: the mark does not leak into the caller of a synchronous begin', async () => {
    const xWrote = deferred();
    const xGo = deferred();
    let xRun!: Promise<unknown>;
    let nested!: Promise<unknown>;
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');
        await connections
          .get()
          .connection()
          .execute(async (handle) => {
            xRun = handle.transaction().execute(async (trx) => {
              await sql`insert into late_notes values (3, 'X')`.execute(trx);
              xWrote.resolve();
              await xGo.promise;
              throw new Rollback();
            });
            await xWrote.promise;
            nested = connections.transaction(async () => {
              await insert(2, 'Y');
            });
            await settle(nested);
            xGo.resolve();
            await settle(xRun);
          });
      }),
    );
    const refused = await settle(nested);

    expect(outcome.resolved).toBe(true);
    expect(refused.error).toBeInstanceOf(TransactionError);
    expect((refused.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
    expect(await labels()).toEqual(['A']);
    await following();
  });

  it('while a db.startTransaction() is open, a transaction() beside it is refused, and its own savepoint calls and commit still work', async () => {
    const outcome = await settle(
      connections.transaction(async () => {
        await insert(1, 'A');

        const started = await connections.get().startTransaction().execute();
        const refused = await settle(
          connections.transaction(async () => {
            await insert(2, 'Y');
          }),
        );

        expect(refused.error).toBeInstanceOf(TransactionError);
        expect((refused.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
        const first = await started.savepoint('s').execute();

        await sql`insert into late_notes values (3, 'gone')`.execute(first);
        await first.rollbackToSavepoint('s').execute();
        const second = await started.savepoint('t').execute();

        await sql`insert into late_notes values (4, 'S')`.execute(second);
        await second.releaseSavepoint('t').execute();
        await started.commit().execute();
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(await labels()).toEqual(['A', 'S']);
    await following();
  });

  it.runIf(serverDriver)(
    "under isolate(), a test's own frameless db.transaction() running above the request's level does not refuse the request's nested transaction()",
    async () => {
      const isolation = await connections.isolate();
      const unbound = AsyncResource.bind(<T>(work: () => T): T => work());
      const wrote = deferred();
      const go = deferred();
      let own!: Promise<unknown>;

      try {
        const outcome = await settle(
          connections.transaction(async () => {
            await insert(1, 'request');
            own = unbound(() =>
              connections
                .get()
                .transaction()
                .execute(async (trx) => {
                  await sql`insert into late_notes values (2, 'own')`.execute(trx);
                  wrote.resolve();
                  await go.promise;
                }),
            );
            await wrote.promise;

            const nested = await settle(
              connections.transaction(async () => {
                await insert(3, 'nested');
              }),
            );

            go.resolve();
            await settle(own);
            expect(nested.error).toBeUndefined();
          }),
        );

        expect(outcome.error).toBeUndefined();
      } finally {
        go.resolve();
        await settle(own);
        await isolation.rollback();
      }
    },
    20_000,
  );

  /** A Kysely instance that is no Marmeon connection: its transactions reach no Marmeon lease. */
  const foreign = () =>
    new Kysely<object>({
      dialect: {
        createAdapter: () => new SqliteAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new SqliteIntrospector(db),
        createQueryCompiler: () => new SqliteQueryCompiler(),
      },
    });

  it('a db.startTransaction() begun inside a transaction of another Kysely instance takes no mark from it: work beside the startTransaction() is refused, work through it runs, and its row is kept', async () => {
    const other = foreign();
    let beside: Awaited<ReturnType<typeof settle>> | undefined;
    const outcome = await settle(
      connections.transaction(async (trx) => {
        await other.transaction().execute(async () => {
          const started = await connections.get().startTransaction().execute();

          beside = await settle(
            withinTransactionLevel(
              trx as never,
              async () => {
                await insert(1, 'beside');
              },
              async () => undefined,
            ),
          );
          await withinTransactionLevel(
            started as never,
            async () => {
              await insert(2, 'through');
            },
            async () => undefined,
          );
          await started.commit().execute();
        });
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(beside).toBeDefined();
    expect(beside!.error).toBeInstanceOf(TransactionError);
    expect((beside!.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
    expect(await labels()).toEqual(['through']);
    await following();
  });

  it('work inside a unit opened through the trx of a db.startTransaction() may start a nested transaction() or a level through the frame trx: it belongs to the unit', async () => {
    const outcome = await settle(
      connections.transaction(async (trx) => {
        const started = await connections.get().startTransaction().execute();

        await withinTransactionLevel(
          started as never,
          async () => {
            await connections.transaction(async () => {
              await insert(1, 'nested');
            });
            await withinTransactionLevel(
              trx as never,
              async () => {
                await insert(2, 'level');
              },
              async () => undefined,
            );
          },
          async () => undefined,
        );
        await started.commit().execute();
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(await labels()).toEqual(['nested', 'level']);
    await following();
  });

  it('a savepoint() of a db.startTransaction() beside a running db.transaction() above it, begun from inside a unit of that startTransaction(), is refused', async () => {
    const wWrote = deferred();
    const wGo = deferred();
    let w!: Promise<unknown>;
    let refused: Awaited<ReturnType<typeof settle>> | undefined;
    const outcome = await settle(
      connections.transaction(async () => {
        const started = await connections.get().startTransaction().execute();

        await withinTransactionLevel(
          started as never,
          async () => {
            w = connections
              .get()
              .transaction()
              .execute(async () => {
                wWrote.resolve();
                await wGo.promise;
              });
            await wWrote.promise;
            refused = await settle(started.savepoint('s').execute());
            wGo.resolve();
            await settle(w);
          },
          async () => undefined,
        );
        await started.commit().execute();
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(refused).toBeDefined();
    expect(refused!.error).toBeInstanceOf(TransactionError);
    expect((refused!.error as Error).message).toContain(SAVEPOINT_BESIDE);
    await following();
  });

  it.runIf(serverDriver)(
    "under isolate(), work of a test's own frameless db.startTransaction() beside a request's running db.transaction() is not refused: no request holds it",
    async () => {
      const isolation = await connections.isolate();
      const unbound = AsyncResource.bind(<T>(work: () => T): T => work());
      const wrote = deferred();
      const go = deferred();
      let request!: Promise<unknown>;
      let own: Awaited<ReturnType<typeof settle>> | undefined;
      let started: Awaited<ReturnType<ReturnType<Kysely<Tables>['startTransaction']>['execute']>> | undefined;

      try {
        started = await unbound(() => connections.get().startTransaction().execute());
        request = settle(
          connections.transaction(async () => {
            await connections
              .get()
              .transaction()
              .execute(async (trx) => {
                await sql`insert into late_notes values (1, 'X')`.execute(trx);
                wrote.resolve();
                await go.promise;
              });
          }),
        );
        await wrote.promise;
        own = await settle(
          unbound(() =>
            withinTransactionLevel(
              started as never,
              async () => {
                await sql`insert into late_notes values (2, 'own')`.execute(started!);
              },
              async () => undefined,
            ),
          ),
        );
        go.resolve();
        expect(((await request) as { error?: unknown }).error).toBeUndefined();
        expect(own.error).toBeUndefined();
        await started!.commit().execute();
        started = undefined;
      } finally {
        go.resolve();
        await settle(request);
        if (started) await settle(started.rollback().execute());
        await isolation.rollback();
      }
    },
    20_000,
  );

  it.runIf(serverDriver)(
    "a transaction() on a second connection, started inside a unit of the first beside a running db.transaction() of that second connection, is refused: the unit exemption holds for the unit's own connection only",
    async () => {
      const wrote = deferred();
      const go = deferred();
      let w!: Promise<unknown>;
      let refused: Awaited<ReturnType<typeof settle>> | undefined;

      try {
        await connections.transaction(async () => {
          await connections.transaction(async (trx) => {
            await withinTransactionLevel(
              trx as never,
              async () => {
                // A transaction() stepped out of the first one holds a connection of its own, with fewer levels than the unit's.
                await outsideTransaction(() =>
                  connections.transaction(async () => {
                    w = connections
                      .get()
                      .transaction()
                      .execute(async () => {
                        wrote.resolve();
                        await go.promise;
                      });
                    await wrote.promise;
                    refused = await settle(connections.transaction(async () => {}));
                    go.resolve();
                    await settle(w);
                  }),
                );
              },
              async () => undefined,
            );
          });
        });
      } finally {
        go.resolve();
        await settle(w);
      }

      expect(refused).toBeDefined();
      expect(refused!.error).toBeInstanceOf(TransactionError);
      expect((refused!.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
    },
    20_000,
  );

  it('a call chain that carries the mark of a finished db.transaction() callback is refused beside a second, running db.transaction()', async () => {
    const wrote = deferred();
    const go = deferred();
    let refused: Awaited<ReturnType<typeof settle>> | undefined;
    let x!: Promise<unknown>;
    const outcome = await settle(
      connections.transaction(async () => {
        let detached!: <T>(work: () => T) => T;

        await connections
          .get()
          .transaction()
          .execute(async () => {
            detached = AsyncResource.bind(<T>(work: () => T): T => work());
          });
        x = connections
          .get()
          .transaction()
          .execute(async (trx) => {
            await sql`insert into late_notes values (1, 'X')`.execute(trx);
            wrote.resolve();
            await go.promise;
          });
        await wrote.promise;
        refused = await settle(detached(() => connections.transaction(async () => {})));
        go.resolve();
        await settle(x);
      }),
    );

    expect(outcome.error).toBeUndefined();
    expect(refused).toBeDefined();
    expect(refused!.error).toBeInstanceOf(TransactionError);
    expect((refused!.error as Error).message).toContain(BESIDE_DB_TRANSACTION);
    await following();
  });
});
