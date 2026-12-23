import { outsideTransaction, TransactionError, TransactionFinishedError } from '@marmeon/core';
import { runTransaction } from '@marmeon/core/internal';
import { CompiledQuery, type DatabaseConnection, type Driver } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BESIDE_STATEMENT,
  BESIDE_TRANSACTION,
  BESIDE_UNIT,
  LEVEL_AFTER_END,
  LEVEL_TAKEN,
  MarmeonDriver,
  OPEN_NESTED,
  OPEN_UNIT,
} from './driver.ts';
import { currentCallbackMark, runAsCallback as inCallback } from './transaction-callback.ts';

interface Hold {
  release(): void;
}

interface Stub {
  readonly marmeon: MarmeonDriver;
  readonly sent: string[];
  /** How many connections went back to the inner driver. */
  released(): number;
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
  let released = 0;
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
    releaseConnection: async () => void released++,
    destroy: async () => {},
  };
  const marmeon = new MarmeonDriver(inner, { name: 'default', driver, target: 'stub' }, { single: driver === 'sqlite' });

  return {
    marmeon,
    sent,
    released: () => released,
    hold(sql) {
      let release!: () => void;

      holds.set(sql, new Promise<void>((resolve) => (release = resolve)));

      return { release };
    },
    failing: (sql, error, times = Infinity) => void failures.set(sql, { error, times }),
    whenSent: (sql) => (sent.includes(sql) ? Promise.resolve() : new Promise<void>((resolve) => waiting.push({ sql, resolve }))),
  };
}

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
  'a level that the driver opens for work on a transaction handle, on $driver',
  ({ driver }) => {
    const BEGIN = driver === 'sqlite' ? 'begin immediate' : 'begin';
    const run = <R>(inner: Stub, body: Parameters<typeof runTransaction<R>>[2]) => runTransaction(inner.marmeon, 'default', body);
    /** What Kysely does to begin a transaction: it takes the connection and begins on it. */
    const begin = async (inner: Stub): Promise<DatabaseConnection> => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});

      return connection;
    };
    const finish = async (
      inner: Stub,
      outer: Parameters<Parameters<typeof runTransaction>[2]>[0],
      ...held: DatabaseConnection[]
    ) => {
      for (const each of held) await inner.marmeon.releaseConnection(each);

      return settle(inner.marmeon.closed(outer, false));
    };

    it("a level opened for work inside the outermost transaction is recorded: the outer commit sends nothing and throws D24 with OPEN_UNIT, the rollback undoes both, and the work's end sends nothing", async () => {
      const inner = stub(driver);
      const working = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const level = await inner.marmeon.openLevel(connection);
        const unit = settle(level.run(() => working.promise));
        const commit = await settle(inner.marmeon.commitTransaction(connection));

        await inner.marmeon.rollbackTransaction(connection);
        const sentAtRollback = [...inner.sent];

        working.open();
        const ended = await unit;
        const closed = await finish(inner, outer, connection);

        return { commit, ended, closed, sentAtRollback };
      });

      expect(outcome.commit).toBeInstanceOf(TransactionError);
      expect((outcome.commit as Error).message).toContain('D24');
      expect((outcome.commit as Error).message).toContain(OPEN_UNIT);
      expect((outcome.commit as Error).message).not.toContain(OPEN_NESTED);
      expect(outcome.ended).toBeInstanceOf(TransactionError);
      expect((outcome.ended as Error).message).toContain(LEVEL_TAKEN);
      expect(outcome.closed).toBeUndefined();
      expect(outcome.sentAtRollback).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'rollback']);
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'rollback']);
    });

    it("the work's own end releases its savepoint and the outer transaction commits; a throwing work rolls back to its savepoint, rejects with its error, and the outer transaction commits", async () => {
      const inner = stub(driver);
      const failure = new Error('work failed');
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const result = await (await inner.marmeon.openLevel(connection)).run(async () => 'done');
        const sentAfterFirst = [...inner.sent];
        const thrown = await settle((await inner.marmeon.openLevel(connection)).run(async () => Promise.reject(failure)));

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { result, thrown, sentAfterFirst, closed };
      });

      expect(outcome.result).toBe('done');
      expect(outcome.thrown).toBe(failure);
      expect(outcome.closed).toBeUndefined();
      expect(outcome.sentAfterFirst).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'release savepoint marmeon_savepoint_1']);
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it('a level is refused before anything is sent when the outermost end is queued, and when no transaction is open', async () => {
      const inner = stub(driver);
      const commitHold = inner.hold('commit');
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const committing = inner.marmeon.commitTransaction(connection);

        await inner.whenSent('commit');
        const queued = await settle(inner.marmeon.openLevel(connection));

        commitHold.release();
        await committing;
        const ended = await settle(inner.marmeon.openLevel(connection));
        const closed = await finish(inner, outer, connection);

        return { queued, ended, closed };
      });

      expect(outcome.queued).toBeInstanceOf(TransactionError);
      expect((outcome.queued as Error).message).toContain(LEVEL_AFTER_END);
      expect(outcome.ended).toBeInstanceOf(TransactionError);
      expect((outcome.ended as Error).message).toContain(LEVEL_AFTER_END);
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'commit']);
    });

    it('a savepoint that completes after the level below it ended is refused, never recorded, and the outer commit stands without D24', async () => {
      const inner = stub(driver);
      const emitted = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const opening = settle(inner.marmeon.openLevel(connection));

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const committing = inner.marmeon.commitTransaction(connection);

        savepointHold.release();
        await committing;
        const refused = await opening;
        const closed = await finish(inner, outer, connection);

        return { refused, closed };
      });

      expect(outcome.refused).toBeInstanceOf(TransactionFinishedError);
      expect((outcome.refused as Error).message).toContain('was committed');
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'commit']);
      expect(emitted).not.toHaveBeenCalled();
    });

    it("a statement in the work's call chain after another end took its level is refused and not sent", async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      const committed = gate();
      let late: unknown;
      let after!: Promise<unknown>;
      const outcome = await run(inner, async (outer) => {
        const frameConnection = await begin(inner);
        // A transaction of Kysely's own on a lease of its own, with the work's level above it.
        const kysely = await begin(inner);
        const level = await inner.marmeon.openLevel(kysely);
        const unit = settle(
          level.run(async () => {
            entered.open();
            await working.promise;
            late = await settle(frameConnection.executeQuery(CompiledQuery.raw('insert late')));
            // Started inside the work, sent when the frame's transaction is over: it belongs to whoever runs on the connection then.
            after = committed.promise.then(() =>
              outsideTransaction(() => settle(frameConnection.executeQuery(CompiledQuery.raw('insert after')))),
            );
          }),
        );

        await entered.promise;
        const commit = await settle(inner.marmeon.commitTransaction(kysely));

        await inner.marmeon.rollbackTransaction(kysely);
        await inner.marmeon.releaseConnection(kysely);
        working.open();
        const ended = await unit;

        await inner.marmeon.commitTransaction(frameConnection);
        // A new transaction on the connection, at the depth the old one had: the statement of the work belongs to whoever runs there now.
        // (SQLite has one connection, which the frame still holds: there is no second transaction to begin.)
        const fresh = driver === 'sqlite' ? undefined : await outsideTransaction(() => begin(inner));

        committed.open();
        const sentAfter = await after;

        if (fresh) await inner.marmeon.commitTransaction(fresh);
        const closed = await finish(inner, outer, frameConnection, ...(fresh ? [fresh] : []));

        return { commit, ended, closed, sentAfter };
      });

      expect(late).toBeInstanceOf(TransactionError);
      expect((late as Error).message).toContain(LEVEL_TAKEN);
      expect(outcome.sentAfter).toBeUndefined();
      expect(outcome.commit).toBeInstanceOf(TransactionError);
      expect((outcome.commit as Error).message).toContain(OPEN_UNIT);
      expect(outcome.ended).toBeInstanceOf(TransactionError);
      expect((outcome.ended as Error).message).toContain(LEVEL_TAKEN);
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).not.toContain('insert late');
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'rollback to savepoint marmeon_savepoint_1',
        'commit',
        ...(driver === 'sqlite' ? ['insert after'] : [BEGIN, 'insert after', 'commit']),
      ]);
    });

    it("the work's end with a nested frame still running above its level sends nothing, throws D24 (OPEN_NESTED), and its rollback overtakes the frame", async () => {
      const inner = stub(driver);
      const begun = gate();
      const levelEnded = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const level = await inner.marmeon.openLevel(connection);
        let nested!: Promise<{ late: unknown; closed: unknown }>;
        const unit = await settle(
          level.run(async () => {
            nested = run(inner, async (frame) => {
              const own = await begin(inner);

              begun.open();
              await levelEnded.promise;
              const late = await settle(own.executeQuery(CompiledQuery.raw('insert late')));

              await inner.marmeon.rollbackTransaction(own);
              await inner.marmeon.releaseConnection(own);

              return { late, closed: await settle(inner.marmeon.closed(frame, false)) };
            });
            await begun.promise;
          }),
        );
        const sentAtEnd = [...inner.sent];

        levelEnded.open();
        const inside = await nested;

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { unit, sentAtEnd, inside, closed };
      });

      expect(outcome.unit).toBeInstanceOf(TransactionError);
      expect((outcome.unit as Error).message).toContain('D24');
      expect((outcome.unit as Error).message).toContain(OPEN_NESTED);
      expect(outcome.sentAtEnd).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'rollback to savepoint marmeon_savepoint_1',
      ]);
      expect(outcome.inside.late).toBeInstanceOf(TransactionFinishedError);
      expect(outcome.inside.closed).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).not.toContain('insert late');
      expect(inner.sent.at(-1)).toBe('commit');
    });

    it("a write that starts in the work's call chain after the work ended normally is not refused", async () => {
      const inner = stub(driver);
      const later = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const level = await inner.marmeon.openLevel(connection);
        let write!: Promise<unknown>;

        await level.run(async () => {
          // Started inside the work, sent after it ended.
          write = later.promise.then(() => settle(connection.executeQuery(CompiledQuery.raw('insert after'))));
        });
        later.open();
        const sent = await write;

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { sent, closed };
      });

      expect(outcome.sent).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'insert after',
        'commit',
      ]);
    });

    it('a unit opened above a running unit from outside its work is refused before anything is sent; one opened from inside its work is not', async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const level = await inner.marmeon.openLevel(connection);
        const unit = settle(
          level.run(async () => {
            entered.open();
            await working.promise;
            await (await inner.marmeon.openLevel(connection)).run(async () => undefined);
          }),
        );

        await entered.promise;
        const beside = await settle(inner.marmeon.openLevel(connection));
        const sentBeside = [...inner.sent];

        working.open();
        const ended = await unit;

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { beside, sentBeside, ended, closed };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_UNIT);
      expect(outcome.sentBeside).toEqual([BEGIN, 'savepoint marmeon_savepoint_1']);
      expect(outcome.ended).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'release savepoint marmeon_savepoint_2',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it("a unit opened from outside the outermost frame's chain is not refused", async () => {
      const inner = stub(driver);
      const ready = gate();
      const done = gate();
      let raw!: DatabaseConnection;
      const running = run(inner, async (outer) => {
        const lease = await inner.marmeon.acquireConnection();

        raw = outer.resource as DatabaseConnection;
        // The frame's own begin: it owns the outermost level.
        await inner.marmeon.beginTransaction(raw, {});
        ready.open();
        await done.promise;
        await inner.marmeon.commitTransaction(raw);
        await inner.marmeon.releaseConnection(lease);

        return settle(inner.marmeon.closed(outer, false));
      });

      await ready.promise;
      const level = await inner.marmeon.openLevel(raw);

      await level.run(async () => undefined);
      done.open();

      expect(await running).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'release savepoint marmeon_savepoint_1', 'commit']);
    });

    it('a unit opened beside a running nested frame, outside it, is refused before anything is sent; one opened inside that frame is not', async () => {
      const inner = stub(driver);
      const entered = gate();
      const leave = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        let inside: unknown;
        const nested = run(inner, async (frame) => {
          const lease = await inner.marmeon.acquireConnection();
          const own = frame.resource as DatabaseConnection;

          // The nested frame's own begin: it owns the level above the outer one.
          await inner.marmeon.beginTransaction(own, {});
          inside = await settle((await inner.marmeon.openLevel(own)).run(async () => undefined));
          entered.open();
          await leave.promise;
          await inner.marmeon.commitTransaction(own);
          await inner.marmeon.releaseConnection(lease);

          return settle(inner.marmeon.closed(frame, false));
        });

        await entered.promise;
        const beside = await settle(inner.marmeon.openLevel(connection));
        const sentBeside = [...inner.sent];

        leave.open();
        const nestedClosed = await nested;

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { beside, sentBeside, inside, nestedClosed, closed };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_TRANSACTION);
      expect(outcome.sentBeside).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'savepoint marmeon_savepoint_2',
        'release savepoint marmeon_savepoint_2',
      ]);
      expect(outcome.inside).toBeUndefined();
      expect(outcome.nestedClosed).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
    });

    it('a level is refused on a lease that holds no level of its own and on one whose level another end took, before anything is sent', async () => {
      const inner = stub(driver);
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const bare = await inner.marmeon.acquireConnection();
        const noLevel = await settle(inner.marmeon.openLevel(bare));
        const kysely = await begin(inner);

        // The outermost transaction ends and takes the level of `kysely`.
        await inner.marmeon.rollbackTransaction(connection);
        const taken = await settle(inner.marmeon.openLevel(kysely));

        await inner.marmeon.rollbackTransaction(kysely);
        await inner.marmeon.releaseConnection(kysely);
        await inner.marmeon.releaseConnection(bare);
        const closed = await finish(inner, outer, connection);

        return { noLevel, taken, closed };
      });

      expect(outcome.noLevel).toBeInstanceOf(TransactionError);
      expect((outcome.noLevel as Error).message).toContain(LEVEL_AFTER_END);
      expect(outcome.taken).toBeInstanceOf(TransactionError);
      expect((outcome.taken as Error).message).toContain(LEVEL_TAKEN);
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'rollback']);
    });

    it("a savepoint that fails is no level: the error is the unit's, and the outer transaction commits without D24", async () => {
      const inner = stub(driver);
      const failure = new Error('savepoint refused');

      inner.failing('savepoint marmeon_savepoint_1', failure, 1);
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const refused = await settle(inner.marmeon.openLevel(connection));
        const commit = await settle(inner.marmeon.commitTransaction(connection));
        const closed = await finish(inner, outer, connection);

        return { refused, commit, closed };
      });

      expect(outcome.refused).toBe(failure);
      expect(outcome.commit).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'commit']);
    });

    it("a release that fails rolls the work back to its savepoint, rejects with the release's error, and the outer transaction commits", async () => {
      const inner = stub(driver);
      const failure = new Error('release refused');

      inner.failing('release savepoint marmeon_savepoint_1', failure, 1);
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const ended = await settle((await inner.marmeon.openLevel(connection)).run(async () => undefined));
        const commit = await settle(inner.marmeon.commitTransaction(connection));
        const closed = await finish(inner, outer, connection);

        return { ended, commit, closed };
      });

      expect(outcome.ended).toBe(failure);
      expect(outcome.commit).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'rollback to savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it('a lease that lost two levels forgets one loss per rollback of its own', async () => {
      const inner = stub(driver);
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        // The second level of the lease is begun inside the callback of the first, as Kysely's own transactions on one handle are.
        const kysely = await inCallback(async () => {
          const lease = await begin(inner);

          await inCallback(() => inner.marmeon.beginTransaction(lease, {}));

          return lease;
        });

        await inner.marmeon.rollbackTransaction(connection);
        const first = await outsideTransaction(() => settle(kysely.executeQuery(CompiledQuery.raw('insert one'))));

        await inner.marmeon.rollbackTransaction(kysely);
        const second = await outsideTransaction(() => settle(kysely.executeQuery(CompiledQuery.raw('insert two'))));

        await inner.marmeon.rollbackTransaction(kysely);
        const third = await outsideTransaction(() => settle(kysely.executeQuery(CompiledQuery.raw('insert three'))));

        await inner.marmeon.releaseConnection(kysely);
        const closed = await finish(inner, outer, connection);

        return { first, second, third, closed };
      });

      expect(outcome.first).toBeInstanceOf(TransactionError);
      expect(outcome.second).toBeInstanceOf(TransactionError);
      expect(outcome.third).toBeUndefined();
      expect(inner.sent).toContain('insert three');
      expect(inner.sent).not.toContain('insert one');
      expect(inner.sent).not.toContain('insert two');
    });

    it("a statement the work sends after its outermost transaction ended, while Kysely's handle still takes statements, is refused and not sent", async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      let late: unknown;
      const host = await begin(inner);
      const level = await inner.marmeon.openLevel(host);
      const unit = settle(
        level.run(async () => {
          entered.open();
          await working.promise;
          late = await settle(host.executeQuery(CompiledQuery.raw('insert late')));
        }),
      );

      await entered.promise;
      const commit = await settle(inner.marmeon.commitTransaction(host));

      await inner.marmeon.rollbackTransaction(host);
      // The end has resolved, the connection is not released yet: Kysely's handle still passes statements for a few microticks.
      working.open();
      await unit;
      await inner.marmeon.releaseConnection(host);

      expect((commit as Error).message).toContain(OPEN_UNIT);
      expect(late).toBeInstanceOf(TransactionError);
      expect((late as Error).message).toContain(LEVEL_TAKEN);
      expect(inner.sent).not.toContain('insert late');
    });

    it('a work that finishes between the refused commit and the rollback does not report success: its end is refused with LEVEL_TAKEN', async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      const host = await begin(inner);
      const level = await inner.marmeon.openLevel(host);
      const unit = settle(
        level.run(async () => {
          entered.open();
          await working.promise;
        }),
      );

      await entered.promise;
      const commit = await settle(inner.marmeon.commitTransaction(host));

      working.open();
      const ended = await unit;

      await inner.marmeon.rollbackTransaction(host);
      await inner.marmeon.releaseConnection(host);

      expect((commit as Error).message).toContain(OPEN_UNIT);
      expect(ended).toBeInstanceOf(TransactionError);
      expect((ended as Error).message).toContain(LEVEL_TAKEN);
    });

    it('a statement of a work after a transaction that was left open at the release is not refused: the connection belongs to whoever has it next', async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      let late: unknown;
      const host = await begin(inner);
      const level = await inner.marmeon.openLevel(host);
      const unit = settle(
        level.run(async () => {
          entered.open();
          await working.promise;
          // The next user of the connection, reached from the work's call chain.
          const next = await inner.marmeon.acquireConnection();

          late = await settle(next.executeQuery(CompiledQuery.raw('insert late')));
          await inner.marmeon.releaseConnection(next);
        }),
      );

      await entered.promise;
      // Kysely skipped the rollback: the release finds the transaction open and undoes it.
      const released = await settle(inner.marmeon.releaseConnection(host));

      working.open();
      await unit;

      expect((released as Error).message).toContain('D24');
      expect(late).not.toBeInstanceOf(TransactionError);
      expect(inner.sent).toContain('insert late');
    });

    // SQLite has one connection: a second lease on the isolation's waits for the first, so the cases need the pool of Postgres.
    describe.runIf(driver === 'pgsql')('under isolate()', () => {
      it("a statement in the work's call chain after another end took its level is refused until the outermost transaction of the app ends, whose level is the second", async () => {
        const inner = stub(driver);
        const isolation = await inner.marmeon.isolate();
        const working = gate();
        const entered = gate();
        const committed = gate();
        let late: unknown;
        let after!: Promise<unknown>;
        const outermost = await begin(inner);
        const kysely = await begin(inner);
        const level = await inner.marmeon.openLevel(kysely);
        const unit = settle(
          level.run(async () => {
            entered.open();
            await working.promise;
            late = await settle(outermost.executeQuery(CompiledQuery.raw('insert late')));
            after = committed.promise.then(() => settle(outermost.executeQuery(CompiledQuery.raw('insert after'))));
          }),
        );

        await entered.promise;
        await settle(inner.marmeon.commitTransaction(kysely));
        await inner.marmeon.rollbackTransaction(kysely);
        await inner.marmeon.releaseConnection(kysely);
        working.open();
        await unit;
        await inner.marmeon.commitTransaction(outermost);
        committed.open();
        const sentAfter = await after;

        await inner.marmeon.releaseConnection(outermost);
        await isolation.rollback();

        expect(late).toBeInstanceOf(TransactionError);
        expect((late as Error).message).toContain(LEVEL_TAKEN);
        expect(sentAfter).toBeUndefined();
        expect(inner.sent).not.toContain('insert late');
        expect(inner.sent).toContain('insert after');
      });

      it("a statement the work sends while the end of its outermost transaction is queued is refused and not sent: no seal covers a savepoint's end", async () => {
        const inner = stub(driver);
        const isolation = await inner.marmeon.isolate();
        const working = gate();
        const entered = gate();
        let late: unknown;
        const host = await begin(inner);
        const level = await inner.marmeon.openLevel(host);
        const unit = settle(
          level.run(async () => {
            entered.open();
            await working.promise;
            late = await settle(host.executeQuery(CompiledQuery.raw('insert late')));
          }),
        );

        await entered.promise;
        const rollbackHold = inner.hold('rollback to savepoint marmeon_savepoint_1');
        const commit = await settle(inner.marmeon.commitTransaction(host));
        const rolling = inner.marmeon.rollbackTransaction(host);

        await inner.whenSent('rollback to savepoint marmeon_savepoint_1');
        working.open();
        await new Promise((resolve) => setImmediate(resolve));
        rollbackHold.release();
        await rolling;
        await unit;
        await inner.marmeon.releaseConnection(host);
        await isolation.rollback();

        expect((commit as Error).message).toContain(OPEN_UNIT);
        expect(late).toBeInstanceOf(TransactionError);
        expect((late as Error).message).toContain(LEVEL_TAKEN);
        expect(inner.sent).not.toContain('insert late');
      });

      it('a work that outlives the rollback of the isolation ends with D24 and LEVEL_TAKEN', async () => {
        const inner = stub(driver);
        const isolation = await inner.marmeon.isolate();
        const working = gate();
        const entered = gate();
        const host = await begin(inner);
        const level = await inner.marmeon.openLevel(host);
        const unit = settle(
          level.run(async () => {
            entered.open();
            await working.promise;
          }),
        );

        await entered.promise;
        await isolation.rollback();
        working.open();
        const ended = await unit;

        expect(ended).toBeInstanceOf(TransactionError);
        expect((ended as Error).message).toContain('D24');
        expect((ended as Error).message).toContain(LEVEL_TAKEN);
      });
    });

    it("a statement of the outer chain is refused while the unit's savepoint is sent and unanswered, and is not sent; the unit's own begin is not refused", async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const opening = inner.marmeon.openLevel(connection);

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        savepointHold.release();
        await (await opening).run(async () => undefined);
        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { beside, closed };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([BEGIN, 'savepoint marmeon_savepoint_1', 'release savepoint marmeon_savepoint_1', 'commit']);
    });

    it("beside a running unit, a statement of the outer chain is refused and one in the unit's work runs; after the unit ended, the outer one runs", async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const level = await inner.marmeon.openLevel(connection);
        const unit = settle(
          level.run(async () => {
            entered.open();
            await working.promise;
            await connection.executeQuery(CompiledQuery.raw('insert N'));
          }),
        );

        await entered.promise;
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        working.open();
        const ended = await unit;
        const after = await settle(connection.executeQuery(CompiledQuery.raw('insert Z')));

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { beside, ended, after, closed };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.ended).toBeUndefined();
      expect(outcome.after).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'insert N',
        'release savepoint marmeon_savepoint_1',
        'insert Z',
        'commit',
      ]);
    });

    it("a unit begun while a nested transaction()'s savepoint is sent and unanswered is refused before its own savepoint is sent, and the nested one keeps its work", async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const begun = gate();
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const nested = settle(
          run(inner, async () => {
            const own = await begin(inner);

            begun.open();
            await own.executeQuery(CompiledQuery.raw('insert N'));
            await inner.marmeon.commitTransaction(own);
            await inner.marmeon.releaseConnection(own);
          }),
        );

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const beside = await settle(inner.marmeon.openLevel(connection));

        savepointHold.release();
        const inside = await nested;

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { beside, inside, closed };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_TRANSACTION);
      expect(outcome.inside).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'insert N',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    it("a second unit begun while the first one's savepoint is sent and unanswered is refused before its savepoint is sent, and the first one keeps its work", async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const first = inner.marmeon.openLevel(connection);

        await inner.whenSent('savepoint marmeon_savepoint_1');
        const second = await settle(inner.marmeon.openLevel(connection));

        savepointHold.release();
        const inside = await settle(
          (await first).run(async () => void (await connection.executeQuery(CompiledQuery.raw('insert N')))),
        );

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { second, inside, closed };
      });

      expect(outcome.second).toBeInstanceOf(TransactionError);
      expect((outcome.second as Error).message).toContain(BESIDE_UNIT);
      expect(outcome.inside).toBeUndefined();
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'insert N',
        'release savepoint marmeon_savepoint_1',
        'commit',
      ]);
    });

    // SQLite hands out its one connection to one holder at a time, so a second transaction cannot take it beside the first.
    it.skipIf(driver === 'sqlite')(
      'a statement of a transaction that holds no level below the running unit runs: it is no work of the transaction the unit belongs to',
      async () => {
        const inner = stub(driver);
        const working = gate();
        const entered = gate();
        const outcome = await run(inner, async (outer) => {
          const connection = await begin(inner);
          const level = await inner.marmeon.openLevel(connection);
          const unit = settle(
            level.run(async () => {
              entered.open();
              await working.promise;
            }),
          );

          await entered.promise;
          const other = await outsideTransaction(() =>
            run(inner, async () => {
              const held = await inner.marmeon.acquireConnection();

              // Not released: the stub's one connection still carries the outer transaction, which a release would find open.
              return settle(held.executeQuery(CompiledQuery.raw('insert S')));
            }),
          );

          working.open();
          const ended = await unit;

          await inner.marmeon.commitTransaction(connection);
          const closed = await finish(inner, outer, connection);

          return { other, ended, closed };
        });

        expect(outcome.other).toBeUndefined();
        expect(outcome.ended).toBeUndefined();
        expect(outcome.closed).toBeUndefined();
        expect(inner.sent).toContain('insert S');
      },
    );

    it("a statement from a unit's work beside a unit that it opened and that still runs is refused: it is not the work of the inner unit", async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      let beside: unknown;
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const outerLevel = await inner.marmeon.openLevel(connection);
        const result = await settle(
          outerLevel.run(async () => {
            const innerLevel = await inner.marmeon.openLevel(connection);
            const running = settle(
              innerLevel.run(async () => {
                entered.open();
                await working.promise;
              }),
            );

            await entered.promise;
            beside = await settle(connection.executeQuery(CompiledQuery.raw('insert A')));

            working.open();
            await running;
          }),
        );

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { result, closed };
      });

      expect(outcome.result).toBeUndefined();
      expect(beside).toBeInstanceOf(TransactionError);
      expect((beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(outcome.closed).toBeUndefined();
      expect(inner.sent).not.toContain('insert A');
    });

    it("a statement of the outer chain queued behind the unit's release is refused when the release fails, and runs after the unit's own rollback", async () => {
      const inner = stub(driver);
      const releaseHold = inner.hold('release savepoint marmeon_savepoint_1');

      inner.failing('release savepoint marmeon_savepoint_1', new Error('release failed'), 1);
      const outcome = await run(inner, async (outer) => {
        const connection = await begin(inner);
        const level = await inner.marmeon.openLevel(connection);
        const unit = settle(level.run(async () => undefined));

        await inner.whenSent('release savepoint marmeon_savepoint_1');
        const beside = await settle(connection.executeQuery(CompiledQuery.raw('insert X')));

        releaseHold.release();
        const ended = await unit;
        const after = await settle(connection.executeQuery(CompiledQuery.raw('insert Y')));

        await inner.marmeon.commitTransaction(connection);
        const closed = await finish(inner, outer, connection);

        return { beside, ended, after, closed };
      });

      expect(outcome.beside).toBeInstanceOf(TransactionError);
      expect((outcome.beside as Error).message).toContain(BESIDE_STATEMENT);
      expect((outcome.ended as Error).message).toBe('release failed');
      expect(outcome.after).toBeUndefined();
      expect(inner.sent).not.toContain('insert X');
      expect(inner.sent).toContain('insert Y');
    });

    it("a statement through the transaction handle of Kysely's own, outside any frame, is refused beside a unit whose savepoint is sent and unanswered or that runs, and a statement inside the unit's work runs", async () => {
      const inner = stub(driver);
      const savepointHold = inner.hold('savepoint marmeon_savepoint_1');
      const working = gate();
      const entered = gate();
      const handle = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(handle, {});
      const opening = inner.marmeon.openLevel(handle);

      await inner.whenSent('savepoint marmeon_savepoint_1');
      const pending = await settle(handle.executeQuery(CompiledQuery.raw('insert P')));

      savepointHold.release();
      const unit = settle(
        (await opening).run(async () => {
          entered.open();
          await working.promise;
          await handle.executeQuery(CompiledQuery.raw('insert N'));
        }),
      );

      await entered.promise;
      const running = await settle(handle.executeQuery(CompiledQuery.raw('insert R')));

      working.open();
      const ended = await unit;
      const after = await settle(handle.executeQuery(CompiledQuery.raw('insert Z')));

      await inner.marmeon.commitTransaction(handle);
      await inner.marmeon.releaseConnection(handle);

      expect(pending).toBeInstanceOf(TransactionError);
      expect((pending as Error).message).toContain(BESIDE_STATEMENT);
      expect(running).toBeInstanceOf(TransactionError);
      expect((running as Error).message).toContain(BESIDE_STATEMENT);
      expect(ended).toBeUndefined();
      expect(after).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'insert N',
        'release savepoint marmeon_savepoint_1',
        'insert Z',
        'commit',
      ]);
    });

    it("a stream through the transaction handle of Kysely's own is refused at its first read beside a running unit, and the connection takes the next statement", async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      const handle = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(handle, {});
      const level = await inner.marmeon.openLevel(handle);
      const unit = settle(
        level.run(async () => {
          entered.open();
          await working.promise;
        }),
      );

      await entered.promise;
      const stream = handle.streamQuery(CompiledQuery.raw('select S'), 1)[Symbol.asyncIterator]();
      const refused = await settle(stream.next());

      working.open();
      const ended = await unit;
      const after = await settle(handle.executeQuery(CompiledQuery.raw('insert Z')));

      await inner.marmeon.commitTransaction(handle);
      await inner.marmeon.releaseConnection(handle);

      expect(refused).toBeInstanceOf(TransactionError);
      expect((refused as Error).message).toContain(BESIDE_STATEMENT);
      expect(ended).toBeUndefined();
      expect(after).toBeUndefined();
      expect(inner.sent).toEqual([
        BEGIN,
        'savepoint marmeon_savepoint_1',
        'release savepoint marmeon_savepoint_1',
        'insert Z',
        'commit',
      ]);
    });

    it("a statement through the handle from a unit's work beside a unit that it opened and that still runs is refused: it is not the work of the inner unit", async () => {
      const inner = stub(driver);
      const working = gate();
      const entered = gate();
      const handle = await inner.marmeon.acquireConnection();
      let beside: unknown;

      await inner.marmeon.beginTransaction(handle, {});
      const outerLevel = await inner.marmeon.openLevel(handle);
      const result = await settle(
        outerLevel.run(async () => {
          const innerLevel = await inner.marmeon.openLevel(handle);
          const running = settle(
            innerLevel.run(async () => {
              entered.open();
              await working.promise;
            }),
          );

          await entered.promise;
          beside = await settle(handle.executeQuery(CompiledQuery.raw('insert A')));
          working.open();
          await running;
        }),
      );

      await inner.marmeon.commitTransaction(handle);
      await inner.marmeon.releaseConnection(handle);

      expect(result).toBeUndefined();
      expect(beside).toBeInstanceOf(TransactionError);
      expect((beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(inner.sent).not.toContain('insert A');
    });
  },
);

describe.each([{ driver: 'pgsql' as const }, { driver: 'sqlite' as const }])(
  'the end of a transaction beside what is still under way, on $driver',
  ({ driver }) => {
    const BEGIN = driver === 'sqlite' ? 'begin immediate' : 'begin';

    it.each(['commit', 'rollback', 'begin'] as const)(
      'releases the connection only after a %s under way has settled',
      async (kind) => {
        const inner = stub(driver);
        const connection = await inner.marmeon.acquireConnection();

        if (kind !== 'begin') await inner.marmeon.beginTransaction(connection, {});
        const held = inner.hold(kind === 'begin' ? BEGIN : kind);
        const work =
          kind === 'begin'
            ? inner.marmeon.beginTransaction(connection, {})
            : kind === 'commit'
              ? inner.marmeon.commitTransaction(connection)
              : inner.marmeon.rollbackTransaction(connection);

        await inner.whenSent(kind === 'begin' ? BEGIN : kind);
        const release = settle(inner.marmeon.releaseConnection(connection));

        await new Promise((resolve) => setImmediate(resolve));
        expect(inner.released()).toBe(0);
        held.release();
        await work;
        const refused = await release;

        expect(inner.released()).toBe(1);
        // A begin nobody ended is undone by the release, and its caller is told.
        if (kind === 'begin') expect((refused as Error).message).toContain('[marmeon:D24]');
        else expect(refused).toBeUndefined();
      },
    );

    it.each(['commits', 'fails'] as const)(
      'commits after work that ran when the callback settled only when that work %s by its own end',
      async (how) => {
        const inner = stub(driver);
        const working = gate();
        const connection = await inner.marmeon.acquireConnection();
        const outcome = await inCallback(async () => {
          await inner.marmeon.beginTransaction(connection, {});
          const mark = currentCallbackMark()!;
          const level = await inner.marmeon.openLevel(connection);
          const unit = settle(
            level.run(async () => {
              await working.promise;
              if (how === 'fails') throw new Error('refused');
            }),
          );

          mark.settled!();
          working.open();
          await unit;

          return settle(inner.marmeon.commitTransaction(connection));
        });

        if (how === 'commits') {
          expect(outcome).toBeUndefined();
          expect(inner.sent.at(-1)).toBe('commit');
        } else {
          expect((outcome as Error).message).toContain(OPEN_UNIT);
          expect(inner.sent).not.toContain('commit');
        }
      },
    );
  },
);
