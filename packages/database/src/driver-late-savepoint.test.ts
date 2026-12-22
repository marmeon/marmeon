import { outsideTransaction, TransactionError, TransactionFinishedError } from '@marmeon/core';
import { runTransaction } from '@marmeon/core/internal';
import {
  CompiledQuery,
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type Driver,
} from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAsCallback as inCallback } from './transaction-callback.ts';
import { BESIDE_DB_TRANSACTION, BESIDE_STATEMENT, CONCURRENT_LEVEL, LEVEL_TAKEN, MarmeonDriver, OPEN_NESTED } from './driver.ts';

interface Hold {
  release(): void;
}

interface Stub {
  readonly marmeon: MarmeonDriver;
  readonly sent: string[];
  /** The statement of this text waits, once it was sent, until the hold is released. */
  hold(sql: string): Hold;
  /** The statement of this text fails with this error, after its hold if it has one. */
  failing(sql: string, error: Error, times?: number): void;
  /** Resolves once a statement of this text was sent. */
  whenSent(sql: string): Promise<void>;
}

/** An inner driver that sends nothing anywhere: begin, commit and rollback go through `executeQuery`, so they queue behind a held statement. */
function stub(driver: 'pgsql' | 'sqlite'): Stub {
  const sent: string[] = [];
  const holds = new Map<string, Promise<void>>();
  const failures = new Map<string, { error: Error; times: number }>();
  const waiting: Array<{ sql: string; resolve: () => void }> = [];
  const connection: DatabaseConnection = {
    executeQuery: async (query: CompiledQuery) => {
      sent.push(query.sql);
      for (const waiter of waiting.filter((each) => each.sql === query.sql)) waiter.resolve();
      await holds.get(query.sql);
      const failure = failures.get(query.sql);

      if (failure && failure.times-- > 0) throw failure.error;

      return { rows: [] };
    },
    streamQuery: async function* () {},
  } as unknown as DatabaseConnection;
  const inner: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async (each) => void (await each.executeQuery(CompiledQuery.raw('begin'))),
    commitTransaction: async (each) => void (await each.executeQuery(CompiledQuery.raw('commit'))),
    rollbackTransaction: async (each) => void (await each.executeQuery(CompiledQuery.raw('rollback'))),
    savepoint: async (_each, name) => void sent.push(`savepoint ${name}`),
    rollbackToSavepoint: async (_each, name) => void sent.push(`rollback to savepoint ${name}`),
    releaseSavepoint: async (_each, name) => void sent.push(`release savepoint ${name}`),
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  const marmeon = new MarmeonDriver(inner, { name: 'default', driver, target: 'stub' }, { single: driver === 'sqlite' });

  return {
    marmeon,
    sent,
    hold(sql) {
      let release!: () => void;

      holds.set(sql, new Promise<void>((resolve) => (release = resolve)));

      return { release };
    },
    failing: (sql, error, times = Infinity) => void failures.set(sql, { error, times }),
    whenSent: (sql) => (sent.includes(sql) ? Promise.resolve() : new Promise<void>((resolve) => waiting.push({ sql, resolve }))),
  };
}

/** A transaction of Kysely's own on a lease of its own, begun in the call chain it is called from. */
const outsideOf = async (inner: Stub): Promise<DatabaseConnection> => {
  const lease = await inner.marmeon.acquireConnection();

  await inner.marmeon.beginTransaction(lease, {});

  return lease;
};

const compile = (() => CompiledQuery.raw('')) as never;

const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));

  return { promise, open };
};

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

afterEach(() => vi.restoreAllMocks());

describe.each([{ driver: 'pgsql' as const }, { driver: 'sqlite' as const }])(
  'a transaction level that ends while another one begins or runs, on $driver',
  ({ driver }) => {
    const BEGIN = driver === 'sqlite' ? 'begin immediate' : 'begin';
    const run = <R>(inner: Stub, body: Parameters<typeof runTransaction<R>>[2]) => runTransaction(inner.marmeon, 'default', body);
    /** What Kysely does to begin a transaction: it takes the connection and begins on it. */
    const begin = async (inner: Stub): Promise<DatabaseConnection> => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});

      return connection;
    };

    it('a savepoint that completes after the outermost transaction committed is refused; the commit stands without D24', async () => {
      const inner = stub(driver);
      const emitted = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const nested = settle(run(inner, async () => begin(inner)));

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const committing = inner.marmeon.commitTransaction(connection);

        savepointHold.release();
        await committing;
        await inner.marmeon.releaseConnection(connection);
        const closed = await settle(inner.marmeon.closed(outer, true));

        return { closed, nested: await nested };
      });

      expect(outcome.closed).toBeUndefined();
      expect(outcome.nested).toBeInstanceOf(TransactionFinishedError);
      expect((outcome.nested as Error).message).toContain('was committed');
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'commit']);
      expect(emitted).not.toHaveBeenCalled();
    });

    it('a nested transaction still running at the outer commit: the commit sends nothing and throws D24, the rollback undoes both, the nested end sends nothing', async () => {
      const inner = stub(driver);
      const begun = gate();
      const outerEnded = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const nested = run(inner, async (frame) => {
          const own = await begin(inner);

          begun.open();
          await outerEnded.promise;
          const late = await settle(own.executeQuery(CompiledQuery.raw('insert late')));

          await inner.marmeon.rollbackTransaction(own);
          await inner.marmeon.releaseConnection(own);
          const closed = await settle(inner.marmeon.closed(frame, false));

          return { late, closed };
        });

        await begun.promise;
        const commit = await settle(inner.marmeon.commitTransaction(connection));

        await inner.marmeon.rollbackTransaction(connection);
        outerEnded.open();
        const inside = await nested;

        await inner.marmeon.releaseConnection(connection);
        const closed = await settle(inner.marmeon.closed(outer, false));

        return { commit, inside, closed };
      });

      expect(outcome.commit).toBeInstanceOf(TransactionError);
      expect((outcome.commit as Error).message).toContain('D24');
      expect((outcome.commit as Error).message).toContain(OPEN_NESTED);
      expect(outcome.inside.late).toBeInstanceOf(TransactionFinishedError);
      expect(outcome.inside.closed).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'rollback']);
    });

    it("inside a surrounding level, a nested frame's end never takes the level below its own", async () => {
      const inner = stub(driver);
      const begun = gate();
      const middleEnded = gate();
      const outcome = await run(inner, async () => {
        const surrounding = await begin(inner);

        return run(inner, async () => {
          const middle = await begin(inner);
          const deepest = run(inner, async () => {
            const own = await begin(inner);

            begun.open();
            await middleEnded.promise;
            await inner.marmeon.rollbackTransaction(own);
            await inner.marmeon.releaseConnection(own);
          });

          await begun.promise;
          await inner.marmeon.rollbackTransaction(middle);
          await inner.marmeon.releaseConnection(middle);
          middleEnded.open();
          await deepest;
          const sentByThen = [...inner.sent];

          return { sentByThen, surrounding };
        }).then(async (inside) => {
          await inner.marmeon.commitTransaction(inside.surrounding);
          await inner.marmeon.releaseConnection(inside.surrounding);

          return inside.sentByThen;
        });
      });

      expect(outcome).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'rollback to savepoint marmeon_savepoint_1',
      ]);
      expect(inner.sent).toEqual([...outcome, 'commit']);
    });

    it('a nested frame that joined before the outermost commit and begins after it sends no begin', async () => {
      const inner = stub(driver);
      const joined = gate();
      const committed = gate();
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = settle(
          run(inner, async () => {
            const own = await inner.marmeon.acquireConnection();

            joined.open();
            await committed.promise;
            try {
              await inner.marmeon.beginTransaction(own, {});
            } finally {
              await inner.marmeon.releaseConnection(own);
            }
          }),
        );

        await joined.promise;
        await inner.marmeon.commitTransaction(connection);
        await inner.marmeon.releaseConnection(connection);
        committed.open();

        return nested;
      });

      expect(outcome).toBeInstanceOf(TransactionFinishedError);
      expect((outcome as Error).message).toContain('was committed');
      expect(inner.sent).toEqual([BEGIN, 'commit']);
    });

    it('the begin of a frame claims the mark of its own execute(): a lease begun by no wrapped execute() in it records none, and a nested transaction() beside that lease is refused', async () => {
      const inner = stub(driver);
      const outcome = await inCallback(() =>
        run(inner, async () => {
          const own = await begin(inner);
          // A Kysely copy Marmeon did not wrap begins its transaction on a lease directly.
          const lease = await begin(inner);
          const nested = await settle(
            run(inner, async () => {
              const level = await begin(inner);

              await inner.marmeon.commitTransaction(level);
              await inner.marmeon.releaseConnection(level);
            }),
          );

          await inner.marmeon.commitTransaction(lease);
          await inner.marmeon.releaseConnection(lease);
          await inner.marmeon.commitTransaction(own);
          await inner.marmeon.releaseConnection(own);

          return nested;
        }),
      );

      expect(outcome).toBeInstanceOf(TransactionError);
      expect((outcome as Error).message).toContain(BESIDE_DB_TRANSACTION);
    });

    it('a lease begun by an unwrapped Kysely copy inside the callback of a transaction that reached no Marmeon lease takes no mark from it: a nested transaction() beside the lease is refused', async () => {
      const inner = stub(driver);
      const plain = new Kysely<object>({
        dialect: {
          createAdapter: () => new SqliteAdapter(),
          createDriver: () => new DummyDriver(),
          createIntrospector: (db) => new SqliteIntrospector(db),
          createQueryCompiler: () => new SqliteQueryCompiler(),
        },
      });
      const outcome = await run(inner, async () => {
        const own = await begin(inner);
        const nested = await plain.transaction().execute(async () => {
          // A Kysely copy Marmeon did not wrap begins its transaction on a lease directly.
          const lease = await begin(inner);
          const beside = await settle(
            run(inner, async () => {
              const level = await begin(inner);

              await inner.marmeon.commitTransaction(level);
              await inner.marmeon.releaseConnection(level);
            }),
          );

          await inner.marmeon.commitTransaction(lease);
          await inner.marmeon.releaseConnection(lease);

          return beside;
        });

        await inner.marmeon.commitTransaction(own);
        await inner.marmeon.releaseConnection(own);

        return nested;
      });

      expect(outcome).toBeInstanceOf(TransactionError);
      expect((outcome as Error).message).toContain(BESIDE_DB_TRANSACTION);
    });

    it('a late savepoint over a frameless level that ended meanwhile is refused with TransactionError, and the depth stays right', async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_2');
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        // A level of Kysely's own, in the call chain of the outer transaction: nobody's frame owns it. The nested transaction() begins inside its callback.
        const late = await inCallback(async () => {
          const frameless = await begin(inner);
          const nested = settle(run(inner, async () => begin(inner)));

          await inner.whenSent('savepoint marmeon_savepoint_2');
          const ending = inner.marmeon.commitTransaction(frameless);

          savepointHold.release();
          await ending;
          await inner.marmeon.releaseConnection(frameless);

          return nested;
        });

        await inner.marmeon.commitTransaction(connection);
        await inner.marmeon.releaseConnection(connection);
        const closed = await settle(inner.marmeon.closed(outer, true));

        return { late, closed };
      });

      expect(outcome.late).toBeInstanceOf(TransactionError);
      expect(outcome.late).not.toBeInstanceOf(TransactionFinishedError);
      expect((outcome.late as Error).message).toContain(CONCURRENT_LEVEL);
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });
    it("a nested frame's end never takes a level below its own after a db.transaction() inside it lost its level", async () => {
      const inner = stub(driver);
      const bBegun = gate();
      const aEnded = gate();
      const fLevel = gate();
      const outcome = await run(inner, async () => {
        const outerConnection = await begin(inner);
        const result = await run(inner, async (aFrame) => {
          const a = await begin(inner);
          const b = run(inner, async () => {
            const own = await begin(inner);
            // A transaction of Kysely's own inside the nested frame: nobody's frame owns it.
            const frameless = await begin(inner);

            bBegun.open();
            await fLevel.promise;
            await inner.marmeon.commitTransaction(frameless);
            await inner.marmeon.releaseConnection(frameless);
            await aEnded.promise;
            const commit = await settle(inner.marmeon.commitTransaction(own));
            const before = inner.sent.length;

            await inner.marmeon.rollbackTransaction(own);
            await inner.marmeon.releaseConnection(own);

            return { commit, rollbackSent: inner.sent.length - before };
          });

          await bBegun.promise;
          const first = await settle(inner.marmeon.commitTransaction(a));

          fLevel.open();
          await new Promise((resolve) => setImmediate(resolve));
          await inner.marmeon.rollbackTransaction(a);
          await inner.marmeon.releaseConnection(a);
          await settle(inner.marmeon.closed(aFrame, false));
          aEnded.open();

          return { first, inside: await b };
        });
        const whileRunning = [...inner.sent];

        await inner.marmeon.commitTransaction(outerConnection);
        await inner.marmeon.releaseConnection(outerConnection);

        return { ...result, whileRunning };
      });

      expect(outcome.first).toBeInstanceOf(TransactionError);
      expect((outcome.first as Error).message).toContain('D24');
      expect((outcome.first as Error).message).toContain(OPEN_NESTED);
      expect(outcome.inside.commit).toBeInstanceOf(TransactionFinishedError);
      expect(outcome.inside.rollbackSent).toBe(0);
      expect(outcome.whileRunning).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'savepoint marmeon_savepoint_3',
        'release savepoint marmeon_savepoint_3',
        'rollback to savepoint marmeon_savepoint_1',
      ]);
      expect(inner.sent.at(-1)).toBe('commit');
    });

    it('an outer commit with a nested frame running that has a level of its own inside sends nothing and throws D24; no release of that level goes out before the rollback', async () => {
      const inner = stub(driver);
      const begun = gate();
      const ended = gate();
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = run(inner, async () => {
          const own = await begin(inner);
          const frameless = await begin(inner);

          begun.open();
          await ended.promise;
          await settle(inner.marmeon.rollbackTransaction(frameless));
          await settle(inner.marmeon.rollbackTransaction(own));
          await inner.marmeon.releaseConnection(frameless);
          await inner.marmeon.releaseConnection(own);
        });

        await begun.promise;
        const commit = await settle(inner.marmeon.commitTransaction(connection));

        await inner.marmeon.rollbackTransaction(connection);
        ended.open();
        await nested;
        await inner.marmeon.releaseConnection(connection);

        return commit;
      });

      expect(outcome).toBeInstanceOf(TransactionError);
      expect((outcome as Error).message).toContain(OPEN_NESTED);
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'savepoint marmeon_savepoint_2', 'rollback']);
    });

    it('a nested transaction that returns after the outer ended: its commit throws TransactionFinishedError and sends nothing', async () => {
      const inner = stub(driver);
      const begun = gate();
      const outerEnded = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const nested = run(inner, async (frame) => {
          const own = await begin(inner);

          begun.open();
          await outerEnded.promise;
          const commit = await settle(inner.marmeon.commitTransaction(own));

          await inner.marmeon.releaseConnection(own);
          const closed = await settle(inner.marmeon.closed(frame, true));

          return { commit, closed };
        });

        await begun.promise;
        const refused = await settle(inner.marmeon.commitTransaction(connection));

        await inner.marmeon.rollbackTransaction(connection);
        outerEnded.open();
        const inside = await nested;

        await inner.marmeon.releaseConnection(connection);
        await settle(inner.marmeon.closed(outer, false));

        return { refused, inside };
      });

      expect((outcome.refused as Error).message).toContain(OPEN_NESTED);
      expect(outcome.inside.commit).toBeInstanceOf(TransactionFinishedError);
      expect((outcome.inside.commit as Error).message).toContain('was rolled back');
      expect(outcome.inside.closed).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'rollback']);
    });
    it('a lease whose level another end took refuses savepoint(), rollbackToSavepoint() and releaseSavepoint() without sending them', async () => {
      const inner = stub(driver);
      const outcome = await run(inner, async () => {
        const outerConnection = await begin(inner);
        const taker = await run(inner, async () => {
          const y = await begin(inner);
          // A transaction of Kysely's own beside the nested frame, on a lease of its own: its level lies above the frame's.
          const x = await outsideOf(inner);

          await inner.marmeon.rollbackTransaction(y);
          await inner.marmeon.releaseConnection(y);

          return x;
        });
        const refused = await Promise.all([
          settle(inner.marmeon.savepoint(taker, 'sp', compile)),
          settle(inner.marmeon.rollbackToSavepoint(taker, 'sp', compile)),
          settle((async () => inner.marmeon.releaseSavepoint(taker, 'sp', compile))()),
        ]);
        const sentBefore = inner.sent.filter((sql) => sql.includes(' sp'));

        await settle(inner.marmeon.rollbackTransaction(taker));
        await inner.marmeon.releaseConnection(taker);
        await inner.marmeon.commitTransaction(outerConnection);
        await inner.marmeon.releaseConnection(outerConnection);

        return { refused, sentBefore };
      });

      for (const error of outcome.refused) {
        expect(error).toBeInstanceOf(TransactionError);
        expect((error as Error).message).toContain(LEVEL_TAKEN);
      }

      expect(outcome.sentBefore).toEqual([]);
    });
    it('closed() of a frame whose level another end took sends nothing, although the levels it knew are open again for other frames', async () => {
      const inner = stub(driver);
      const gBegun = gate();
      let overtaken!: Parameters<MarmeonDriver['closed']>[0];
      const outcome = await run(inner, async () => {
        const outerConnection = await begin(inner);
        const middle = await run(inner, async () => {
          const own = await begin(inner);
          const taken = run(inner, async (frame) => {
            overtaken = frame;
            await begin(inner);
            gBegun.open();
          });

          await gBegun.promise;
          await taken;
          await inner.marmeon.rollbackTransaction(own);
          await inner.marmeon.releaseConnection(own);
        });

        void middle;
        // Two frames now hold the levels (2 and 3) that the overtaken frame once knew.
        const h = await run(inner, async () => {
          const hConnection = await begin(inner);
          const i = await run(inner, async () => {
            const iConnection = await begin(inner);

            await inner.marmeon.closed(overtaken, false);
            await inner.marmeon.commitTransaction(iConnection);
            await inner.marmeon.releaseConnection(iConnection);
          });

          void i;
          await inner.marmeon.commitTransaction(hConnection);
          await inner.marmeon.releaseConnection(hConnection);
        });

        void h;
        await inner.marmeon.commitTransaction(outerConnection);
        await inner.marmeon.releaseConnection(outerConnection);

        return [...inner.sent];
      });

      expect(outcome).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'rollback to savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'release savepoint marmeon_savepoint_2',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });
    /** A lease that opened two levels (db.connection() with two transactions of Kysely's own) loses both to the end of a nested frame below them. */
    const lostTwo = async (
      inner: Stub,
      then: (lease: DatabaseConnection, frameConnection: DatabaseConnection) => Promise<unknown>,
    ) =>
      run(inner, async () => {
        const outerConnection = await begin(inner);
        const lease = await inner.marmeon.acquireConnection();
        const y = run(inner, async () => {
          const own = await begin(inner);

          // The second level is begun inside the callback of the first, as two transactions of one handle of Kysely's are.
          await inCallback(async () => {
            await inner.marmeon.beginTransaction(lease, {});
            await inCallback(() => inner.marmeon.beginTransaction(lease, {}));
          });
          await inner.marmeon.rollbackTransaction(own);
          await inner.marmeon.releaseConnection(own);
        });

        await y;
        const result = await then(lease, outerConnection);

        await inner.marmeon.releaseConnection(lease);
        await inner.marmeon.commitTransaction(outerConnection);
        await inner.marmeon.releaseConnection(outerConnection);

        return result;
      });
    const sql = (text: string) => CompiledQuery.raw(text);

    it('a lease that lost two levels refuses statements until both of its rollbacks ran, and takes statements and a new transaction after them', async () => {
      const inner = stub(driver);
      const outcome = (await lostTwo(inner, async (lease) => {
        const refused = await settle(lease.executeQuery(sql('select lost')));

        await inner.marmeon.rollbackTransaction(lease);
        const stillRefused = await settle(lease.executeQuery(sql('select lost again')));

        await inner.marmeon.rollbackTransaction(lease);
        const accepted = await settle(lease.executeQuery(sql('select accepted')));

        await inner.marmeon.beginTransaction(lease, {});
        const inside = await settle(lease.executeQuery(sql('select inside')));

        await inner.marmeon.commitTransaction(lease);

        return { refused, stillRefused, accepted, inside };
      })) as Record<string, unknown>;

      expect((outcome.refused as Error).message).toContain(LEVEL_TAKEN);
      expect((outcome.stillRefused as Error).message).toContain(LEVEL_TAKEN);
      expect(outcome.accepted).toBeUndefined();
      expect(outcome.inside).toBeUndefined();
      expect(inner.sent.filter((statement) => statement.startsWith('select'))).toEqual(['select accepted', 'select inside']);
    });

    it('a lease that began again after it lost its levels is a transaction of its own once more', async () => {
      const inner = stub(driver);
      const outcome = await lostTwo(inner, async (lease) => {
        await inner.marmeon.rollbackTransaction(lease);
        await inner.marmeon.beginTransaction(lease, {});
        const inside = await settle(lease.executeQuery(sql('select inside')));

        await inner.marmeon.commitTransaction(lease);

        return inside;
      });

      expect(outcome).toBeUndefined();
      expect(inner.sent).toContain('select inside');
    });
    it('a failed release of a savepoint does not bring back a level that another end took meanwhile', async () => {
      const inner = stub(driver);
      const emitted = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      const releaseHold = inner.hold('release savepoint marmeon_savepoint_1');

      inner.failing('release savepoint marmeon_savepoint_1', new Error('release failed'));
      const outcome = await run(inner, async () => {
        const outerConnection = await begin(inner);
        const nested = run(inner, async () => {
          const own = await begin(inner);
          const committed = await settle(inner.marmeon.commitTransaction(own));

          await inner.marmeon.releaseConnection(own);

          return committed;
        });

        await inner.whenSent('release savepoint marmeon_savepoint_1');
        const rollingBack = inner.marmeon.rollbackTransaction(outerConnection);

        releaseHold.release();
        await rollingBack;
        const committed = await nested;

        await inner.marmeon.releaseConnection(outerConnection);

        return committed;
      });

      expect((outcome as Error).message).toBe('release failed');
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'release savepoint marmeon_savepoint_1', 'rollback']);
      expect(emitted).not.toHaveBeenCalled();
    });

    it("a failed release of a lease's savepoint leaves its level to its own rollback, which undoes it and lets the outer transaction commit", async () => {
      const inner = stub(driver);

      inner.failing('release savepoint marmeon_savepoint_1', new Error('release failed'));
      const outcome = await run(inner, async () => {
        const outerConnection = await begin(inner);
        const lease = await begin(inner);
        const failed = await settle(inner.marmeon.commitTransaction(lease));
        const rolledBack = await settle(inner.marmeon.rollbackTransaction(lease));

        await inner.marmeon.releaseConnection(lease);
        await inner.marmeon.commitTransaction(outerConnection);
        await inner.marmeon.releaseConnection(outerConnection);

        return { failed, rolledBack };
      });

      expect((outcome.failed as Error).message).toBe('release failed');
      expect(outcome.rolledBack).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it("a failed commit of a lease's outermost transaction is followed by its own rollback, and a clean new begin", async () => {
      const inner = stub(driver);

      inner.failing('commit', new Error('commit failed'));
      const lease = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(lease, {});
      const failed = await settle(inner.marmeon.commitTransaction(lease));
      const rolledBack = await settle(inner.marmeon.rollbackTransaction(lease));

      await inner.marmeon.beginTransaction(lease, {});
      await inner.marmeon.rollbackTransaction(lease);
      await inner.marmeon.releaseConnection(lease);

      expect((failed as Error).message).toBe('commit failed');
      expect(rolledBack).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'commit', 'rollback', BEGIN, 'rollback']);
    });
    it('a late savepoint over a level that began and ended meanwhile (the same depth again) is refused', async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const lease = await inner.marmeon.acquireConnection();
        const first = inner.marmeon.beginTransaction(lease, {});

        await inner.whenSent('savepoint marmeon_savepoint_1');
        // Reads the depth of the first one still, and queues its savepoint behind it.
        const nested = settle(
          run(inner, async () => {
            const own = await inner.marmeon.acquireConnection();

            try {
              await inner.marmeon.beginTransaction(own, {});
            } finally {
              await inner.marmeon.releaseConnection(own);
            }
          }),
        );

        await new Promise((resolve) => setImmediate(resolve));
        savepointHold.release();
        await first;
        const ending = inner.marmeon.commitTransaction(lease);
        const late = await nested;

        await ending;
        await inner.marmeon.releaseConnection(lease);
        await inner.marmeon.commitTransaction(connection);
        await inner.marmeon.releaseConnection(connection);

        return late;
      });

      expect(outcome).toBeInstanceOf(TransactionError);
      expect((outcome as Error).message).toContain(CONCURRENT_LEVEL);
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it('a failed rollback to a savepoint leaves the level below unable to commit: D24, and a rollback instead of the commit', async () => {
      const inner = stub(driver);

      inner.failing('rollback to savepoint marmeon_savepoint_1', new Error('rollback to failed'));
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = await begin(inner);
        const rolledBack = await settle(inner.marmeon.rollbackTransaction(nested));

        await inner.marmeon.releaseConnection(nested);
        const commit = await settle(inner.marmeon.commitTransaction(connection));

        // Only a refused commit leaves the level to its rollback; a commit that went through fails the assertions below instead.
        if (commit instanceof Error) await inner.marmeon.rollbackTransaction(connection);
        await inner.marmeon.releaseConnection(connection);

        return { rolledBack, commit };
      });

      expect((outcome.rolledBack as Error).message).toBe('rollback to failed');
      expect(outcome.commit).toBeInstanceOf(TransactionError);
      expect((outcome.commit as Error).message).toContain('rollback of a transaction nested in this one failed');
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'rollback',
      ]);
    });
    it('a later accepted rollback to a savepoint does not clear the failure of an earlier one: the outer still cannot commit', async () => {
      const inner = stub(driver);

      inner.failing('rollback to savepoint marmeon_savepoint_1', new Error('rollback to failed'), 1);
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const first = await begin(inner);
        const failed = await settle(inner.marmeon.rollbackTransaction(first));

        await inner.marmeon.releaseConnection(first);
        const second = await begin(inner);

        await inner.marmeon.rollbackTransaction(second);
        await inner.marmeon.releaseConnection(second);
        const commit = await settle(inner.marmeon.commitTransaction(connection));

        // Only a refused commit leaves the level to its rollback; a commit that went through fails the assertions below instead.
        if (commit instanceof Error) await inner.marmeon.rollbackTransaction(connection);
        await inner.marmeon.releaseConnection(connection);

        return { failed, commit };
      });

      expect((outcome.failed as Error).message).toBe('rollback to failed');
      expect(outcome.commit).toBeInstanceOf(TransactionError);
      expect((outcome.commit as Error).message).toContain('rollback of a transaction nested in this one failed');
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'rollback',
      ]);
    });

    it("a failed release of a level begun on the connection itself inside a frame keeps the level to that handle's rollback, not the frame's", async () => {
      const inner = stub(driver);

      inner.failing('release savepoint marmeon_savepoint_1', new Error('release failed'));
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);

        await inner.marmeon.beginTransaction(connection, {});
        const failed = await settle(inner.marmeon.commitTransaction(connection));

        await inner.marmeon.rollbackTransaction(connection);
        const commit = await settle(inner.marmeon.commitTransaction(connection));

        await inner.marmeon.releaseConnection(connection);

        return { failed, commit };
      });

      expect((outcome.failed as Error).message).toBe('release failed');
      expect(outcome.commit).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });
    it('a failed rollback to a savepoint in closed() leaves the level below unable to commit', async () => {
      const inner = stub(driver);

      inner.failing('rollback to savepoint marmeon_savepoint_1', new Error('rollback to failed'), 1);
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const closed = await run(inner, async (frame) => {
          const own = await begin(inner);

          await own.executeQuery(CompiledQuery.raw('insert N'));
          const result = await settle(inner.marmeon.closed(frame, false));

          await inner.marmeon.releaseConnection(own);

          return result;
        });
        const commit = await settle(inner.marmeon.commitTransaction(connection));

        // Only a refused commit leaves the level to its rollback; a commit that went through fails the assertions below instead.
        if (commit instanceof Error) await inner.marmeon.rollbackTransaction(connection);
        await inner.marmeon.releaseConnection(connection);

        return { closed, commit };
      });

      expect((outcome.closed as Error).message).toBe('rollback to failed');
      expect(outcome.commit).toBeInstanceOf(TransactionError);
      expect((outcome.commit as Error).message).toContain('rollback of a transaction nested in this one failed');
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'insert N',
        'rollback to savepoint marmeon_savepoint_1',
        'rollback',
      ]);
    });

    /** A nested transaction that begins, signals, waits for `go`, then ends with its commit. `inside` runs in the nested frame's call chain once `go` opened. */
    const nestedLevel = (
      inner: Stub,
      begun: ReturnType<typeof gate>,
      go: ReturnType<typeof gate>,
      inside?: (own: DatabaseConnection) => Promise<unknown>,
      ends: 'commit' | 'rollback' = 'commit',
    ) =>
      settle(
        run(inner, async () => {
          const own = await begin(inner);

          begun.open();
          await go.promise;
          await inside?.(own);
          await (ends === 'commit' ? inner.marmeon.commitTransaction(own) : inner.marmeon.rollbackTransaction(own));
          await inner.marmeon.releaseConnection(own);
        }),
      );
    const finish = async (inner: Stub, connection: DatabaseConnection) => {
      await inner.marmeon.commitTransaction(connection);
      await inner.marmeon.releaseConnection(connection);
    };

    it("a statement of the outer chain is refused while the nested level's savepoint is sent and unanswered, and is not sent", async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = nestedLevel(
          inner,
          gate(),
          (() => {
            const go = gate();

            go.open();

            return go;
          })(),
        );

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        savepointHold.release();
        const inside = await nested;

        await finish(inner, connection);

        return { beside, inside };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.inside).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'release savepoint marmeon_savepoint_1', 'commit']);
    });

    it("with the nested level recorded, the outer chain's statement is refused and the nested chain's runs", async () => {
      const inner = stub(driver);
      const begun = gate();
      const go = gate();
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = nestedLevel(inner, begun, go, (own) => own.executeQuery(CompiledQuery.raw('insert N')));

        await begun.promise;
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        go.open();
        const inside = await nested;

        await finish(inner, connection);

        return { beside, inside };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.inside).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'insert N',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it.each(['commit', 'rollback'] as const)(
      'a statement queued before the nested savepoint runs, whatever the nested transaction does after it (%s)',
      async (ends) => {
        const inner = stub(driver);
        const statementHold = inner.hold('insert B');
        const outcome = await run(inner, async () => {
          const connection = await begin(inner);
          const before = settle(connection.executeQuery(CompiledQuery.raw('insert B')));

          await inner.whenSent('insert B');
          const go = gate();

          go.open();
          const nested = nestedLevel(inner, gate(), go, undefined, ends);

          statementHold.release();
          const result = { before: await before, inside: await nested };

          await finish(inner, connection);

          return result;
        });

        expect(outcome.before).toBeUndefined();
        expect(outcome.inside).toBeUndefined();
        expect(inner.sent).toEqual([
          BEGIN,
          'insert B',
          'savepoint marmeon_savepoint_1',
          ends === 'commit' ? 'release savepoint marmeon_savepoint_1' : 'rollback to savepoint marmeon_savepoint_1',
          'commit',
        ]);
      },
    );

    it.each(['rollback to'])(
      "a statement of the outer chain runs once the nested level's %s savepoint is queued",
      async (end) => {
        const inner = stub(driver);
        const endHold = inner.hold(`${end} savepoint marmeon_savepoint_1`);
        const ending = gate();
        const outcome = await run(inner, async () => {
          const connection = await begin(inner);
          const nested = settle(
            run(inner, async () => {
              const own = await begin(inner);
              const done = end === 'release' ? inner.marmeon.commitTransaction(own) : inner.marmeon.rollbackTransaction(own);

              ending.open();
              await done;
              await inner.marmeon.releaseConnection(own);
            }),
          );

          await ending.promise;
          await inner.whenSent(`${end} savepoint marmeon_savepoint_1`);
          const after = settle(connection.executeQuery(CompiledQuery.raw('insert X')));

          endHold.release();
          const result = { after: await after, inside: await nested };

          await finish(inner, connection);

          return result;
        });

        expect(outcome.after).toBeUndefined();
        expect(outcome.inside).toBeUndefined();
        expect(inner.sent).toEqual([
          BEGIN,
          'savepoint marmeon_savepoint_1',
          `${end} savepoint marmeon_savepoint_1`,
          'insert X',
          'commit',
        ]);
      },
    );

    it('after the nested savepoint failed, a statement of the outer chain runs: the pending level is gone', async () => {
      const inner = stub(driver);

      inner.failing('savepoint marmeon_savepoint_1', new Error('savepoint failed'), 1);
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = await settle(run(inner, async () => begin(inner)));
        const after = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        await finish(inner, connection);

        return { nested, after };
      });

      expect((outcome.nested as Error).message).toBe('savepoint failed');
      expect(outcome.after).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'insert X', 'commit']);
    });

    it('a stream of the outer chain opened while the nested level runs is refused at its first read, before it takes its turn', async () => {
      const inner = stub(driver);
      const begun = gate();
      const go = gate();
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = nestedLevel(inner, begun, go);

        await begun.promise;
        const stream = connection.streamQuery(CompiledQuery.raw('select S'), 1)[Symbol.asyncIterator]();
        const refused = await settle(stream.next());

        go.open();
        const inside = await nested;
        const after = await settle(connection.executeQuery(CompiledQuery.raw('insert Z')));

        await finish(inner, connection);

        return { refused, inside, after };
      });

      expect(outcome.refused).toBeInstanceOf(TransactionError);
      expect((outcome.refused as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.inside).toBeUndefined();
      expect(outcome.after).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'insert Z',
        'commit',
      ]);
    });

    it("a db.transaction() savepoint begun from a frame's call chain beside an outer statement is no nested transaction() of that frame: the statement runs", async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const lease = await inner.marmeon.acquireConnection();
        const kysely = settle(
          run(inner, async () => {
            // The frame holds the connection (it is routed through it), but its own begin has not come: the lease's begin is not it.
            const mine = await inner.marmeon.acquireConnection();

            await inner.marmeon.beginTransaction(lease, {});
            await inner.marmeon.releaseConnection(mine);
          }),
        );

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const beside = settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        savepointHold.release();
        const result = { beside: await beside, kysely: await kysely };

        await inner.marmeon.commitTransaction(lease);
        await inner.marmeon.releaseConnection(lease);
        await finish(inner, connection);

        return result;
      });

      expect(outcome.kysely).toBeUndefined();
      expect(outcome.beside).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'insert X',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it("a db.transaction() begun from the outer chain while the nested level's savepoint is sent and unanswered is refused before its own savepoint is sent", async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const lease = await inner.marmeon.acquireConnection();
        const go = gate();

        go.open();
        const nested = nestedLevel(inner, gate(), go);

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const beside = await settle(inner.marmeon.beginTransaction(lease, {}));

        savepointHold.release();
        const inside = await nested;

        await inner.marmeon.releaseConnection(lease);
        await finish(inner, connection);

        return { beside, inside };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.inside).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'release savepoint marmeon_savepoint_1', 'commit']);
    });

    it('a statement queued behind the nested savepoint is refused although the savepoint then fails: both sides raced a nested transaction that was not awaited', async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');

      inner.failing('savepoint marmeon_savepoint_1', new Error('savepoint failed'), 1);
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = settle(run(inner, async () => begin(inner)));

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        savepointHold.release();
        const inside = await nested;

        await finish(inner, connection);

        return { beside, inside };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect((outcome.inside as Error).message).toBe('savepoint failed');
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'commit']);
    });

    it("a statement of the outer chain queued behind the nested level's release is refused, whether the release then succeeds or fails, and is not sent", async () => {
      const inner = stub(driver);
      const releaseHold = inner.hold('release savepoint marmeon_savepoint_1');
      const ending = gate();
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = settle(
          run(inner, async () => {
            const own = await begin(inner);
            const done = inner.marmeon.commitTransaction(own);

            ending.open();
            await done;
            await inner.marmeon.releaseConnection(own);
          }),
        );

        await ending.promise;
        await inner.whenSent('release savepoint marmeon_savepoint_1');
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        releaseHold.release();
        const inside = await nested;
        const after = await settle(connection.executeQuery(CompiledQuery.raw('insert Y')));

        await finish(inner, connection);

        return { beside, inside, after };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.inside).toBeUndefined();
      expect(outcome.after).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'insert Y',
        'commit',
      ]);
    });

    it("after a nested level's release failed, a statement of the outer chain is refused until the level's own rollback ran, and runs after it", async () => {
      const inner = stub(driver);
      const failed = gate();
      const go = gate();

      inner.failing('release savepoint marmeon_savepoint_1', new Error('release failed'), 1);
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = settle(
          run(inner, async () => {
            const own = await begin(inner);
            const commit = await settle(inner.marmeon.commitTransaction(own));

            failed.open();
            await go.promise;
            await inner.marmeon.rollbackTransaction(own);
            await inner.marmeon.releaseConnection(own);

            return commit;
          }),
        );

        await failed.promise;
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        go.open();
        const inside = await nested;
        const after = await settle(connection.executeQuery(CompiledQuery.raw('insert Y')));

        await finish(inner, connection);

        return { beside, inside, after };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.after).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'insert Y',
        'commit',
      ]);
    });

    it("a statement through the handle of Kysely's own, sent from outside the callback's call chain beside a running nested transaction(), is not judged: it runs", async () => {
      const inner = stub(driver);
      const begun = gate();
      const go = gate();
      let handle!: DatabaseConnection;
      const outcome = await run(inner, async () => {
        const connection = await begin(inner);
        const nested = settle(
          run(inner, async () => {
            const own = await begin(inner);

            // A transaction of Kysely's own begun inside the nested frame: begun beside nothing that runs.
            handle = await outsideOf(inner);
            begun.open();
            await go.promise;
            await inner.marmeon.commitTransaction(handle);
            await inner.marmeon.releaseConnection(handle);
            await inner.marmeon.commitTransaction(own);
            await inner.marmeon.releaseConnection(own);
          }),
        );

        await begun.promise;
        const beside = await outsideTransaction(() => settle(handle.executeQuery(CompiledQuery.raw('insert H'))));

        go.open();
        const inside = await nested;

        await finish(inner, connection);

        return { beside, inside };
      });

      expect(outcome.beside).toBeUndefined();
      expect(outcome.inside).toBeUndefined();
      expect(inner.sent).toContain('insert H');
    });
  },
);
