import { outsideTransaction, TransactionError, TransactionFinishedError } from '@marmeon/core';
import { runTransaction, type TransactionFrame } from '@marmeon/core/internal';
import {
  AbortedTransactionError,
  CompiledQuery as Compiled,
  isAbortedTransactionError,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalogRunnerOn } from './catalog-path.ts';
import { SchemaMetadata } from './metadata.ts';
import { LATE_FAILURE, MarmeonDriver, releasedOpen, type DriverContext } from './driver.ts';

interface Stub {
  readonly marmeon: MarmeonDriver;
  readonly sent: string[];
  /** How often the inner driver handed out a connection. */
  readonly acquired: number;
  readonly released: DatabaseConnection[];
  /** What a statement of this text answers with instead of succeeding. */
  readonly fail: Map<string, unknown>;
  /** The rows a statement of this text answers with. */
  readonly answer: Map<string, unknown[]>;
  /** A statement of this text answers only once this promise settled. */
  readonly hold: Map<string, Promise<void>>;
  /** What a Postgres would have answered with an error, when the stub emulates its savepoints (`savepoints: true`). */
  readonly refusals: unknown[];
  readonly discarded: DatabaseConnection[];
  rollbackFails: boolean;
  commitAborts: boolean;
}

/** An inner driver that sends nothing anywhere: it records what a Postgres driver would have sent, and fails on demand. */
function stub(init: { context?: Partial<DriverContext>; single?: boolean; distinct?: boolean; savepoints?: boolean } = {}): Stub {
  const sent: string[] = [];
  const fail = new Map<string, unknown>();
  const answer = new Map<string, unknown[]>();
  const hold = new Map<string, Promise<void>>();
  const refusals: unknown[] = [];
  const stack: string[] = [];
  let aborted = false;
  const released: DatabaseConnection[] = [];
  const discarded: DatabaseConnection[] = [];
  const state = { rollbackFails: false, commitAborts: false, acquired: 0 };
  // Postgres: a release of a savepoint or a rollback to it destroys the savepoints set after it; naming one that is gone is an error that aborts the transaction.
  const emulate = (text: string) => {
    const named = /^(savepoint|release savepoint|rollback to savepoint) (\S+)$/.exec(text);
    const refuse = (code: string): never => {
      const error = Object.assign(new Error(`${code}: ${text}`), { code });

      refusals.push(error);
      aborted = true;
      throw error;
    };

    if (named?.[1] === 'rollback to savepoint') {
      const at = stack.lastIndexOf(named[2]!);

      if (at < 0) return refuse('3B001');
      stack.length = at + 1;
      aborted = false;

      return;
    }

    if (aborted && text !== 'rollback') return refuse('25P02');
    if (named?.[1] === 'savepoint') stack.push(named[2]!);
    if (named?.[1] === 'release savepoint') {
      const at = stack.lastIndexOf(named[2]!);

      if (at < 0) return refuse('3B001');
      stack.length = at;
    }
  };
  const connect = (): DatabaseConnection =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        sent.push(query.sql);
        await hold.get(query.sql);
        if (fail.has(query.sql)) throw fail.get(query.sql);
        if (init.savepoints) emulate(query.sql);

        return { rows: answer.get(query.sql) ?? [] };
      },
      streamQuery: async function* () {},
    }) as unknown as DatabaseConnection;
  const connection = connect();
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => {
      state.acquired++;

      return init.distinct ? connect() : connection;
    },
    beginTransaction: async (each) => void (await each.executeQuery(Compiled.raw('begin'))),
    commitTransaction: async () => {
      sent.push('commit');
      if (state.commitAborts) throw new AbortedTransactionError();
    },
    rollbackTransaction: async (each) => {
      sent.push('rollback');
      if (state.rollbackFails) {
        // What the dialect's own driver does when its rollback fails.
        discarded.push(each);
        throw new Error('the connection is gone');
      }
    },
    releaseConnection: async (each) => void released.push(each),
    destroy: async () => {},
  };
  const marmeon = new MarmeonDriver(
    driver,
    { name: 'default', driver: 'pgsql', target: 'stub', ...init.context },
    init.single ? { single: true } : {},
  );

  return {
    marmeon,
    sent,
    get acquired() {
      return state.acquired;
    },
    released,
    fail,
    answer,
    hold,
    refusals,
    discarded,
    get rollbackFails() {
      return state.rollbackFails;
    },
    set rollbackFails(value: boolean) {
      state.rollbackFails = value;
    },
    get commitAborts() {
      return state.commitAborts;
    },
    set commitAborts(value: boolean) {
      state.commitAborts = value;
    },
  };
}

const warnings = () => vi.spyOn(process, 'emitWarning').mockImplementation(() => {});

afterEach(() => vi.restoreAllMocks());

const insert = (text: string) => Compiled.raw(text);
const server = (code: string, message: string) => Object.assign(new Error(message), { code, severity: 'ERROR' });

describe('a commit that Postgres answers with a rollback, at the driver', () => {
  it('rejects with D24 and the aborted error as cause, a rollback after it sends nothing, and the next begin sends begin', async () => {
    const inner = stub();

    inner.commitAborts = true;
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    const error = await inner.marmeon.commitTransaction(connection).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(TransactionError);
    expect((error as Error).message).toContain(LATE_FAILURE);
    expect((error as Error).message).toContain('D24');
    expect(isAbortedTransactionError((error as Error).cause)).toBe(true);
    // The error that escapes is never the one that makes Kysely skip its rollback.
    expect(isAbortedTransactionError(error)).toBe(false);
    await inner.marmeon.rollbackTransaction(connection);
    expect(inner.sent).toEqual(['begin', 'commit']);
    inner.commitAborts = false;
    await inner.marmeon.beginTransaction(connection, {});
    expect(inner.sent).toEqual(['begin', 'commit', 'begin']);
    await inner.marmeon.commitTransaction(connection);
    await inner.marmeon.releaseConnection(connection);
    expect(inner.sent).toEqual(['begin', 'commit', 'begin', 'commit']);
  });

  it('a rollback that is not owed is not remembered: the next transaction on the connection rolls back for real', async () => {
    const inner = stub();

    inner.commitAborts = true;
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    await inner.marmeon.commitTransaction(connection).catch(() => undefined);
    // Nobody rolled back; the connection goes back to the pool and is handed out again.
    await inner.marmeon.releaseConnection(connection);
    const again = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(again, {});
    await inner.marmeon.rollbackTransaction(again);
    expect(inner.sent).toEqual(['begin', 'commit', 'begin', 'rollback']);
  });
});

describe('the statements that arrive after a commit Postgres answered with a rollback', () => {
  it('are refused without being sent between the aborted commit and the rollback after it, which sends nothing and lets the connection take statements again', async () => {
    const inner = stub();

    inner.commitAborts = true;
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    await inner.marmeon.commitTransaction(connection).catch(() => undefined);
    const refused = await connection.executeQuery(insert('insert late')).then(
      () => 'ran',
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(TransactionError);
    expect(refused).not.toBeInstanceOf(TransactionFinishedError);
    await inner.marmeon.rollbackTransaction(connection);
    await connection.executeQuery(insert('select 1'));
    await inner.marmeon.releaseConnection(connection);
    expect(inner.sent).toEqual(['begin', 'commit', 'select 1']);
    // After the release the pool hands the connection out again.
    await (await inner.marmeon.acquireConnection()).executeQuery(insert('select 2'));
    expect(inner.sent.at(-1)).toBe('select 2');
  });

  it('are refused for an ambient transaction as work of a transaction that was rolled back, not committed — and its rollback is answered, then everything runs again', async () => {
    const inner = stub();

    inner.commitAborts = true;
    const outcome = await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      await inner.marmeon.commitTransaction(connection).catch(() => undefined);
      const late = await connection.executeQuery(insert('insert late')).then(
        () => 'ran',
        (error: unknown) => error,
      );

      await inner.marmeon.rollbackTransaction(connection);
      await inner.marmeon.releaseConnection(connection);

      return late;
    });

    expect(outcome).toBeInstanceOf(TransactionFinishedError);
    expect((outcome as Error).message).toContain('was rolled back');
    expect(inner.sent).toEqual(['begin', 'commit']);
  });
});

describe('the rollbacks the driver sends on its own', () => {
  it('refuse a frameless statement that arrives while the release of a connection with an open transaction rolls it back, and still send the rollback', async () => {
    warnings();
    const inner = stub();
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    const releasing = inner.marmeon.releaseConnection(connection).catch((error: unknown) => error);
    const refused = await connection.executeQuery(insert('insert late')).then(
      () => 'ran',
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(TransactionError);
    expect(await releasing).toBeInstanceOf(TransactionError);
    expect(inner.sent).toEqual(['begin', 'rollback']);
  });

  it('refuse the work of the frame while the release of a connection with an open transaction rolls it back', async () => {
    warnings();
    const inner = stub();
    const outcome = await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      // The final release of the connection, which finds the transaction still open; the frame's own acquisition stays counted.
      const releasing = inner.marmeon.releaseDetached(connection).catch((error: unknown) => error);
      const refused = await connection.executeQuery(insert('insert late')).then(
        () => 'ran',
        (error: unknown) => error,
      );

      return { refused, released: await releasing };
    });

    expect(outcome.refused).toBeInstanceOf(TransactionFinishedError);
    expect(outcome.released).toBeInstanceOf(TransactionError);
    expect(inner.sent).toEqual(['begin', 'rollback']);
  });

  it('refuse the work of a nested frame while closed() rolls back a level nobody closed', async () => {
    const inner = stub();
    const outcome = await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});

      return runTransaction(inner.marmeon, 'default', async (frame) => {
        const own = await inner.marmeon.acquireConnection();

        await inner.marmeon.beginTransaction(own, {});
        await inner.marmeon.beginTransaction(own, {});
        const closing = inner.marmeon.closed(frame, true).then(
          () => undefined,
          (error: unknown) => error,
        );
        const refused = await own.executeQuery(insert('insert late')).then(
          () => 'ran',
          (error: unknown) => error,
        );

        return { refused, closed: await closing };
      });
    });

    expect(outcome.refused).toBeInstanceOf(TransactionFinishedError);
    expect(outcome.closed).toBeInstanceOf(TransactionError);
    expect(inner.sent).toEqual([
      'begin',
      'savepoint marmeon_savepoint_1',
      'savepoint marmeon_savepoint_2',
      'rollback to savepoint marmeon_savepoint_1',
      'release savepoint marmeon_savepoint_1',
    ]);
  });

  it('seal the connection against a frameless statement while closed() rolls it back, and take one again once it did', async () => {
    const inner = stub();

    await twoFramesOf(inner, async ({ a, own }) => {
      const closing = inner.marmeon.closed(a, true).then(
        () => undefined,
        (error: unknown) => error,
      );
      const during = await outsideTransaction(() =>
        own.executeQuery(insert('insert during')).then(
          () => 'ran',
          (error: unknown) => error,
        ),
      );

      expect(during).toBeInstanceOf(TransactionError);
      expect(during).not.toBeInstanceOf(TransactionFinishedError);
      expect(await closing).toBeInstanceOf(TransactionError);
      await outsideTransaction(() => own.executeQuery(insert('insert after')));
      expect(inner.sent).toEqual(['begin', 'rollback', 'insert after']);
    });
  });

  it('send the savepoint rollback of closed() for a level nobody closed, although the frame is marked ended by then', async () => {
    const inner = stub();
    const error = await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});

      return runTransaction(inner.marmeon, 'default', async (frame) => {
        const own = await inner.marmeon.acquireConnection();

        await inner.marmeon.beginTransaction(own, {});
        // A level inside it that nothing closes.
        await inner.marmeon.beginTransaction(own, {});

        return inner.marmeon.closed(frame, true).then(
          () => undefined,
          (caught: unknown) => caught,
        );
      });
    });

    expect((error as Error).message).toContain('D24');
    expect(inner.sent).toEqual([
      'begin',
      'savepoint marmeon_savepoint_1',
      'savepoint marmeon_savepoint_2',
      'rollback to savepoint marmeon_savepoint_1',
      'release savepoint marmeon_savepoint_1',
    ]);
  });

  it('refuse the work of the frame while closed() rolls back the connection it still holds, and still send the rollback', async () => {
    const inner = stub();

    await twoFramesOf(inner, async ({ a, own }) => {
      const closing = inner.marmeon.closed(a, true).then(
        () => undefined,
        (error: unknown) => error,
      );
      const refused = await own.executeQuery(insert('insert late')).then(
        () => 'ran',
        (error: unknown) => error,
      );

      expect(refused).toBeInstanceOf(TransactionFinishedError);
      expect(await closing).toBeInstanceOf(TransactionError);
      expect(inner.sent).toEqual(['begin', 'rollback']);
    });
  });
});

describe('the note that a transaction ended by a rollback answer is not owed a rollback', () => {
  it('goes at the release: a rollback with no begin after it is refused again, not answered silently', async () => {
    const inner = stub();

    inner.commitAborts = true;
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    await inner.marmeon.commitTransaction(connection).catch(() => undefined);
    await inner.marmeon.releaseConnection(connection);
    await expect(inner.marmeon.rollbackTransaction(connection)).rejects.toThrow('No transaction is open');
  });

  it('goes at the next begin too: a transaction begun on the connection without a release in between rolls back for real', async () => {
    const inner = stub();

    inner.commitAborts = true;
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    await inner.marmeon.commitTransaction(connection).catch(() => undefined);
    inner.commitAborts = false;
    await inner.marmeon.beginTransaction(connection, {});
    await inner.marmeon.rollbackTransaction(connection);
    expect(inner.sent).toEqual(['begin', 'commit', 'begin', 'rollback']);
  });
});

describe('a connection released with a transaction still recorded', () => {
  it('is rolled back before it goes back to the pool, and says so in a warning with the name and the code only', async () => {
    const warn = warnings();
    const inner = stub();
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    // Whoever thought it committed did not: the release says so with D24, after the rollback and the release itself.
    const refused = await inner.marmeon.releaseConnection(connection).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(refused).toBeInstanceOf(TransactionError);
    expect((refused as Error).message).toContain(releasedOpen('default'));
    expect(inner.sent).toEqual(['begin', 'rollback']);
    expect(inner.released).toHaveLength(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'A transaction on "default" was still open when its connection was released; Marmeon rolled it back',
      {
        type: 'MarmeonDatabaseWarning',
        code: 'MARMEON_TRANSACTION_LEFT_OPEN',
      },
    );
    const again = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(again, {});
    expect(inner.sent).toEqual(['begin', 'rollback', 'begin']);
  });

  it('is released anyway when the rollback fails, after the dialect discarded it, and its depth is gone (the release still refuses with D24)', async () => {
    const warn = warnings();
    const inner = stub();
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    inner.rollbackFails = true;
    await expect(inner.marmeon.releaseConnection(connection)).rejects.toBeInstanceOf(TransactionError);
    expect(inner.discarded).toHaveLength(1);
    expect(inner.released).toHaveLength(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'A transaction on "default" was still open when its connection was released; Marmeon rolled it back — the rollback failed; the driver discards or resets the connection',
      { type: 'MarmeonDatabaseWarning', code: 'MARMEON_TRANSACTION_LEFT_OPEN' },
    );
    inner.rollbackFails = false;
    // The failed rollback left the connection sealed; the pool hands it out again.
    await inner.marmeon.beginTransaction(await inner.marmeon.acquireConnection(), {});
    expect(inner.sent.at(-1)).toBe('begin');
  });

  it('a connection without a transaction sends nothing at its release and warns of nothing', async () => {
    const warn = warnings();
    const inner = stub();
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.releaseConnection(connection);
    expect(inner.sent).toEqual([]);
    expect(inner.released).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a transaction that ended through commit and rollback releases without a warning', async () => {
    const warn = warnings();
    const inner = stub();
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    await inner.marmeon.commitTransaction(connection);
    await inner.marmeon.releaseConnection(connection);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('the release of a savepoint that fails', () => {
  const nested = async (inner: Stub) => {
    const connection = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(connection, {});
    await inner.marmeon.beginTransaction(connection, {});

    return connection;
  };

  it('with the answer for an aborted transaction (25P02) throws D24 with that answer as cause', async () => {
    const inner = stub();
    const connection = await nested(inner);
    const answer = server('25P02', 'current transaction is aborted, commands ignored until end of transaction block');

    inner.fail.set('release savepoint marmeon_savepoint_1', answer);
    const error = await inner.marmeon.commitTransaction(connection).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(TransactionError);
    expect((error as Error).message).toContain(LATE_FAILURE);
    expect((error as Error).cause).toBe(answer);
  });

  it('with any other error comes through as it is', async () => {
    const inner = stub();
    const connection = await nested(inner);
    const answer = server('58000', 'system error');

    inner.fail.set('release savepoint marmeon_savepoint_1', answer);
    await expect(inner.marmeon.commitTransaction(connection)).rejects.toBe(answer);
  });
});

/** As {@link twoFrames} below, with a second statement of frame A on the connection (`own`), still out. */
async function twoFramesOf(inner: Stub, then: (frames: { a: TransactionFrame; own: DatabaseConnection }) => Promise<void>) {
  const { marmeon } = inner;

  await runTransaction(marmeon, 'default', async (frame) => {
    const connection = await marmeon.acquireConnection();

    await marmeon.beginTransaction(connection, {});
    const own = await marmeon.acquireConnection();

    await then({ a: frame, own });

    return 'a';
  });
}

describe('closed(): the outermost transaction while a holder keeps the connection', () => {
  /** Two frames on one connection object, as on SQLite: frame B began first, frame A holds the connection now. */
  async function twoFrames(inner: Stub, then: (frames: { a: TransactionFrame; b: TransactionFrame }) => Promise<void>) {
    const { marmeon } = inner;
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let frameB!: TransactionFrame;
    const b = runTransaction(marmeon, 'default', async (frame) => {
      frameB = frame;
      await marmeon.acquireConnection();
      ready.resolve();
      await gate.promise;

      return 'b';
    });

    await ready.promise;
    try {
      await runTransaction(marmeon, 'default', async (frame) => {
        const connection = await marmeon.acquireConnection();

        await marmeon.beginTransaction(connection, {});
        await then({ a: frame, b: frameB });

        return 'a';
      });
    } finally {
      gate.resolve();
      await b;
    }
  }

  it("does not roll back for a frame whose holders are not the connection's, and does for the frame that owns them", async () => {
    const inner = stub();

    await twoFrames(inner, async ({ a, b }) => {
      await expect(inner.marmeon.closed(b, true)).resolves.toBeUndefined();
      expect(inner.sent).toEqual(['begin']);
      await expect(inner.marmeon.closed(a, true)).rejects.toBeInstanceOf(TransactionError);
      expect(inner.sent).toEqual(['begin', 'rollback']);
    });
  });

  it("tells a failed rollback in a warning and still throws D24 (or leaves the caller's error alone)", async () => {
    const warn = warnings();
    const inner = stub();

    inner.rollbackFails = true;
    await twoFrames(inner, async ({ a }) => {
      await expect(inner.marmeon.closed(a, true)).rejects.toThrow('D24');
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'A transaction on "default" was still open when its connection was released; Marmeon rolled it back — the rollback failed; the driver discards or resets the connection',
      { type: 'MarmeonDatabaseWarning', code: 'MARMEON_TRANSACTION_LEFT_OPEN' },
    );
    const second = stub();

    second.rollbackFails = true;
    await twoFrames(second, async ({ a }) => {
      await expect(second.marmeon.closed(a, false)).resolves.toBeUndefined();
    });
  });
});

describe('a transaction frame of the driver that finished without a level of its own', () => {
  /** A frame on `default` that sends no statement, so no `begin`; the late work comes from a transaction on another connection. */
  async function late(inner: Stub, outcome: 'commit' | 'rollback') {
    const gate = Promise.withResolvers<void>();
    let lateAcquire!: Promise<unknown>;
    const outer = runTransaction(inner.marmeon, 'default', async () => {
      lateAcquire = runTransaction({}, 'other', async () => {
        await gate.promise;

        return inner.marmeon.acquireConnection();
      });
      if (outcome === 'rollback') throw new Error('body failed');
    });

    await outer.catch(() => undefined);
    gate.resolve();

    return lateAcquire.then(
      () => undefined,
      (caught: unknown) => caught,
    );
  }

  it('refuses a connection that work from another connection asks for after the frame committed', async () => {
    const inner = stub();
    const error = await late(inner, 'commit');

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as TransactionFinishedError).message).toContain('ran after that transaction was committed');
    expect((error as TransactionFinishedError).connection).toBe('default');
    expect(inner.acquired).toBe(0);
    expect(inner.sent).toEqual([]);
  });

  it('refuses a connection that work from another connection asks for after the frame rolled back', async () => {
    const inner = stub();
    const error = await late(inner, 'rollback');

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as TransactionFinishedError).message).toContain('was rolled back');
    expect(inner.acquired).toBe(0);
    expect(inner.sent).toEqual([]);
  });

  it.each([
    ['committed', false],
    ['rolled back', true],
  ])('refuses late work, while the frame around is open, that a nested frame without a level %s', async (state, fails) => {
    const inner = stub();
    const gate = Promise.withResolvers<void>();
    let lateAcquire!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      await runTransaction(inner.marmeon, 'default', async () => {
        lateAcquire = runTransaction({}, 'other', async () => {
          await gate.promise;

          return inner.marmeon.acquireConnection();
        });
        if (fails) throw new Error('nested failed');
      }).catch(() => undefined);
      gate.resolve();
      const error = await lateAcquire.then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as TransactionFinishedError).message).toContain(`was ${state}`);
      expect(inner.acquired).toBe(0);
    });
    expect(inner.sent).toEqual([]);
  });

  it('refuses refuseEnded() for a finished frame that never owned a level', async () => {
    const inner = stub();
    let frame!: TransactionFrame;

    await runTransaction(inner.marmeon, 'default', async (each) => void (frame = each));

    expect(() => inner.marmeon.refuseEnded(frame)).toThrow(TransactionFinishedError);
  });

  it('refuses a statement on a connection that work from another connection took while the frame was open, after the frame finished', async () => {
    const inner = stub();
    const taken = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let late!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      late = runTransaction({}, 'other', async () => {
        const connection = await inner.marmeon.acquireConnection();

        await connection.executeQuery(insert('insert into early values (1)'));
        taken.resolve();
        await gate.promise;
        await connection.executeQuery(insert('insert into late values (1)'));
      });
      late.catch(() => undefined);
      await taken.promise;
    });
    gate.resolve();
    const error = await late.then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as TransactionFinishedError).message).toContain('was committed');
    expect(inner.sent).toContain('insert into early values (1)');
    expect(inner.sent).not.toContain('insert into late values (1)');
  });

  it('refuses a statement of a nested frame that is still open when the frame around it, on the same connection, finished', async () => {
    const inner = stub();
    const taken = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let late!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      await inner.marmeon.acquireConnection();
      late = runTransaction({}, 'other', () =>
        runTransaction(inner.marmeon, 'default', async () => {
          const connection = await inner.marmeon.acquireConnection();

          await connection.executeQuery(insert('insert into early values (1)'));
          taken.resolve();
          await gate.promise;
          await connection.executeQuery(insert('insert into late values (1)'));
        }),
      );
      late.catch(() => undefined);
      await taken.promise;
    });
    gate.resolve();
    const error = await late.then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as TransactionFinishedError).message).toContain('was committed');
    expect(inner.sent).toContain('insert into early values (1)');
    expect(inner.sent).not.toContain('insert into late values (1)');
  });

  it('still hands out a connection inside an open frame without a level', async () => {
    const inner = stub();

    await runTransaction(inner.marmeon, 'default', async (frame) => {
      inner.marmeon.refuseEnded(frame);
      await expect(inner.marmeon.acquireConnection()).resolves.toBeDefined();
      expect(inner.acquired).toBe(1);
    });
  });
});

/** What a connection of the driver needs of the schema metadata, with the wait of `settle()` in the test's hands. */
function waiting(settle: (own: DatabaseConnection) => Promise<void>, refresh?: (own: DatabaseConnection) => Promise<void>) {
  const metadata = {
    managed: true,
    settle: async (own: DatabaseConnection) => settle(own),
    refresh: async (own: DatabaseConnection) => refresh?.(own),
    as: <T>(_owner: unknown, work: () => T) => work(),
    release: () => {},
    holds: () => false,
  };
  // Only the statement of the test is resolved: the driver's own `commit` and `rollback` pass the same hook.
  const deferred = { deferred: (query: CompiledQuery) => query.sql === 'insert late', resolve: (query: CompiledQuery) => query };

  return { metadata, deferred } as unknown as Pick<DriverContext, 'metadata' | 'deferred'>;
}

describe('a statement of a transaction that waits to be resolved past its end', () => {
  const late = Compiled.raw('insert late');
  const refused = (work: Promise<unknown>) =>
    work.then(
      () => undefined,
      (caught: unknown) => caught,
    );

  /** Kysely's order: acquire, begin, the statement (not awaited), the end, the release; the gate opens after the frame settled. */
  async function ended(end: 'commit' | 'rollback', send: (connection: DatabaseConnection) => Promise<unknown>) {
    const gate = Promise.withResolvers<void>();
    const inner = stub({ context: waiting(() => gate.promise) });
    let pending!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      pending = send(connection);
      pending.catch(() => undefined);
      if (end === 'commit') await inner.marmeon.commitTransaction(connection);
      else await inner.marmeon.rollbackTransaction(connection);
      await inner.marmeon.releaseConnection(connection);
      if (end === 'rollback') throw new Error('body failed');
    }).catch(() => undefined);
    gate.resolve();

    return { inner, error: await refused(pending) };
  }

  it.each([
    ['commit', 'committed'],
    ['rollback', 'rolled back'],
  ] as const)('refuses it after the transaction ended by a %s and released, and sends nothing', async (end, state) => {
    const { inner, error } = await ended(end, (connection) => connection.executeQuery(late));

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as Error).message).toContain(`was ${state}`);
    expect(inner.sent).not.toContain('insert late');
  });

  it('refuses a stream of it the same way', async () => {
    const { inner, error } = await ended('commit', async (connection) => {
      for await (const chunk of connection.streamQuery(late, 1)) void chunk;
    });

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect(inner.sent).not.toContain('insert late');
  });

  it('refuses it after the savepoint around it rolled back and released, while the transaction around that goes on and commits', async () => {
    const gate = Promise.withResolvers<void>();
    const inner = stub({ context: waiting(() => gate.promise) });
    let pending!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const outer = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(outer, {});
      await runTransaction(inner.marmeon, 'default', async () => {
        const connection = await inner.marmeon.acquireConnection();

        await inner.marmeon.beginTransaction(connection, {});
        pending = connection.executeQuery(late);
        pending.catch(() => undefined);
        await inner.marmeon.rollbackTransaction(connection);
        await inner.marmeon.releaseConnection(connection);
        throw new Error('nested failed');
      }).catch(() => undefined);
      gate.resolve();
      const error = await refused(pending);

      expect(error).toBeInstanceOf(TransactionFinishedError);
      expect((error as Error).message).toContain('was rolled back');
      await inner.marmeon.commitTransaction(outer);
      await inner.marmeon.releaseConnection(outer);
    });
    expect(inner.sent).not.toContain('insert late');
    expect(inner.sent.at(-1)).toBe('commit');
  });

  it('refuses the schema load that the statement starts on its connection once the transaction ended, and the statement with it', async () => {
    const gate = Promise.withResolvers<void>();
    const inner = stub({
      context: waiting(async (own) => {
        await gate.promise;
        await own.executeQuery(Compiled.raw('select catalog'));
      }),
    });
    let pending!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      pending = connection.executeQuery(late);
      pending.catch(() => undefined);
      await inner.marmeon.commitTransaction(connection);
      await inner.marmeon.releaseConnection(connection);
    });
    gate.resolve();
    const error = await refused(pending);

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect(inner.sent).not.toContain('select catalog');
    expect(inner.sent).not.toContain('insert late');
  });

  it('sends the schema load that the statement starts while the transaction is open', async () => {
    const inner = stub({
      context: waiting(async (own) => void (await own.executeQuery(Compiled.raw('select catalog')))),
    });

    await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      await connection.executeQuery(late);
      await inner.marmeon.commitTransaction(connection);
      await inner.marmeon.releaseConnection(connection);
    });
    expect(inner.sent).toEqual(['begin', 'select catalog', 'insert late', 'commit']);
  });

  it('refuses the schema load that a connection handed out inside a savepoint starts after the savepoint ended, though the transaction around it is open', async () => {
    const gate = Promise.withResolvers<void>();
    const armed = { value: false };
    const inner = stub({
      context: waiting(
        async () => {},
        async (own) => {
          if (!armed.value) return;
          await gate.promise;
          await own.executeQuery(Compiled.raw('select catalog join'));
        },
      ),
    });
    let pending!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const outer = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(outer, {});
      await runTransaction(inner.marmeon, 'default', async () => {
        armed.value = true;
        pending = inner.marmeon.acquireConnection();
        pending.catch(() => undefined);
      });
      gate.resolve();
      expect(await refused(pending)).toBeInstanceOf(TransactionFinishedError);
      expect(inner.sent).not.toContain('select catalog join');
      await inner.marmeon.commitTransaction(outer);
      await inner.marmeon.releaseConnection(outer);
    });
  });

  it('refuses the schema load that a connection handed out inside a transaction starts after that transaction ended', async () => {
    const gate = Promise.withResolvers<void>();
    const armed = { value: false };
    const inner = stub({
      context: waiting(
        async () => {},
        async (own) => {
          if (!armed.value) return;
          await gate.promise;
          await own.executeQuery(Compiled.raw('select catalog join'));
        },
      ),
    });
    let pending!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const outer = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(outer, {});
      await runTransaction(inner.marmeon, 'default', async () => {
        armed.value = true;
        pending = inner.marmeon.acquireConnection();
        pending.catch(() => undefined);
      });
      await inner.marmeon.commitTransaction(outer);
      await inner.marmeon.releaseConnection(outer);
    });
    gate.resolve();
    expect(await refused(pending)).toBeInstanceOf(TransactionFinishedError);
    expect(inner.sent).not.toContain('select catalog join');
  });

  it('refuses a stream of the schema load once the transaction ended', async () => {
    const gate = Promise.withResolvers<void>();
    let streamed: unknown = 'not refused';
    const inner = stub({
      context: waiting(async (own) => {
        await gate.promise;
        streamed = await refused(
          (async () => {
            for await (const chunk of own.streamQuery(Compiled.raw('select catalog stream'), 1)) void chunk;
          })(),
        );
      }),
    });
    let pending!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      pending = connection.executeQuery(late);
      pending.catch(() => undefined);
      await inner.marmeon.commitTransaction(connection);
      await inner.marmeon.releaseConnection(connection);
    });
    gate.resolve();
    await refused(pending);
    expect(streamed).toBeInstanceOf(TransactionFinishedError);
  });

  it('finishes the catalog read under way before the savepoint of its statement ends, and sends no further read, so the transaction around it commits', async () => {
    const readHeld = Promise.withResolvers<void>();
    const inner = stub({
      context: waiting(async (own) => {
        await catalogRunnerOn(own, 'pgsql')('select catalog');
        await catalogRunnerOn(own, 'pgsql')('select second catalog');
      }),
      savepoints: true,
    });

    inner.answer.set(`select pg_catalog.current_setting('search_path') as path`, [{ path: 'app' }]);
    inner.hold.set('select catalog', readHeld.promise);
    let pending!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const outer = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(outer, {});
      await runTransaction(inner.marmeon, 'default', async () => {
        const connection = await inner.marmeon.acquireConnection();

        await inner.marmeon.beginTransaction(connection, {});
        pending = connection.executeQuery(late);
        pending.catch(() => undefined);
        // The load has set its probe savepoint and pinned the path, and waits for its read.
        while (!inner.sent.includes('select catalog')) await new Promise((resolve) => setImmediate(resolve));
        // The end queues behind the whole read, its release included; the next read of the load is refused.
        const rolledBack = inner.marmeon.rollbackTransaction(connection);

        readHeld.resolve();
        await rolledBack;
        await inner.marmeon.releaseConnection(connection);
        throw new Error('savepoint failed');
      }).catch(() => undefined);
      expect(await refused(pending)).toBeInstanceOf(TransactionFinishedError);
      await outer.executeQuery(Compiled.raw('select outer'));
      await inner.marmeon.commitTransaction(outer);
      await inner.marmeon.releaseConnection(outer);
    });
    expect(inner.refusals).toEqual([]);
    expect(inner.sent.slice(inner.sent.indexOf('select catalog'))).toEqual([
      'select catalog',
      `select pg_catalog.set_config('search_path', $1, true)`,
      'release savepoint marmeon_catalog_probe',
      'rollback to savepoint marmeon_savepoint_1',
      'select outer',
      'commit',
    ]);
  });

  it('lets a caller that waited for a schema load that the end of its transaction refused load on its own connection', async () => {
    const readHeld = Promise.withResolvers<void>();
    const metadata = new SchemaMetadata('sqlite', 'default', false);
    const first = await firstCatalogQuery();
    const inner = stub({
      context: {
        metadata,
        deferred: { deferred: (query: CompiledQuery) => query.sql === 'insert late', resolve: (query: CompiledQuery) => query },
      },
    });
    const other = await stub().marmeon.acquireConnection();
    let pending!: Promise<unknown>;
    let waiter!: Promise<void>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      metadata.invalidate();
      inner.hold.set(first, readHeld.promise);
      pending = connection.executeQuery(late);
      pending.catch(() => undefined);
      while (!inner.sent.includes(first)) await new Promise((resolve) => setImmediate(resolve));
      // The end queues behind the first statement of the load; a caller on another connection waits for that load.
      const committing = inner.marmeon.commitTransaction(connection);

      waiter = metadata.refresh(other);
      waiter.catch(() => undefined);
      readHeld.resolve();
      await committing;
      await inner.marmeon.releaseConnection(connection);
    });
    await expect(waiter).resolves.toBeUndefined();
    expect(await refused(pending)).toBeInstanceOf(TransactionFinishedError);
    expect(metadata.fresh).toBe(true);
  });

  it('refuses the statement of a transaction that finished, whose query id a transaction of another request runs too, and lets the other one through', async () => {
    const gate = Promise.withResolvers<void>();
    const inner = stub({ context: waiting(() => gate.promise), distinct: true });
    const shared = Compiled.raw('insert late');
    const sentShared = () => inner.sent.filter((text) => text === 'insert late');
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    const finished = Promise.withResolvers<void>();
    const other = runTransaction({}, 'other', () =>
      runTransaction(inner.marmeon, 'default', async () => {
        const connection = await inner.marmeon.acquireConnection();

        await inner.marmeon.beginTransaction(connection, {});
        // Another request: the same compiled statement, still waiting for the schema while the first transaction is over.
        await finished.promise;
        second = connection.executeQuery(shared);
        second.catch(() => undefined);
        gate.resolve();
        await second;
        await inner.marmeon.commitTransaction(connection);
        await inner.marmeon.releaseConnection(connection);
      }),
    );

    await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      first = connection.executeQuery(shared);
      first.catch(() => undefined);
      await inner.marmeon.commitTransaction(connection);
      await inner.marmeon.releaseConnection(connection);
    });
    finished.resolve();
    await other;
    expect(await refused(first)).toBeInstanceOf(TransactionFinishedError);
    expect(await refused(second)).toBeUndefined();
    expect(sentShared()).toHaveLength(1);
  });

  it('refuses the statement of a savepoint that rolled back, whose query id the transaction around it runs too, and lets the outer one through', async () => {
    const gate = Promise.withResolvers<void>();
    const inner = stub({ context: waiting(() => gate.promise) });
    const shared = Compiled.raw('insert late');
    let inSavepoint!: Promise<unknown>;
    let inOuter!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const outer = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(outer, {});
      await runTransaction(inner.marmeon, 'default', async () => {
        const connection = await inner.marmeon.acquireConnection();

        await inner.marmeon.beginTransaction(connection, {});
        inSavepoint = connection.executeQuery(shared);
        inSavepoint.catch(() => undefined);
        await inner.marmeon.rollbackTransaction(connection);
        await inner.marmeon.releaseConnection(connection);
        throw new Error('savepoint failed');
      }).catch(() => undefined);
      inOuter = outer.executeQuery(shared);
      inOuter.catch(() => undefined);
      gate.resolve();
      expect(await refused(inSavepoint)).toBeInstanceOf(TransactionFinishedError);
      expect(await refused(inOuter)).toBeUndefined();
      await inner.marmeon.commitTransaction(outer);
      await inner.marmeon.releaseConnection(outer);
    });
    expect(inner.sent.filter((text) => text === 'insert late')).toHaveLength(1);
  });

  it('sends the deferred statement of work that took its connection after the frame ended and released it, on a single connection', async () => {
    const gate = Promise.withResolvers<void>();
    const inner = stub({ context: waiting(() => Promise.resolve()), single: true });
    let work!: Promise<unknown>;

    await runTransaction(inner.marmeon, 'default', async () => {
      const connection = await inner.marmeon.acquireConnection();

      await inner.marmeon.beginTransaction(connection, {});
      work = (async () => {
        await gate.promise;
        const own = await inner.marmeon.acquireDetached();

        await own.executeQuery(late);
        await inner.marmeon.releaseDetached(own);
      })();
      work.catch(() => undefined);
      await inner.marmeon.commitTransaction(connection);
      await inner.marmeon.releaseConnection(connection);
    });
    gate.resolve();
    await expect(work).resolves.toBeUndefined();
    expect(inner.sent).toContain('insert late');
  });
});

describe("a statement on a lease of Kysely's own transaction that waits to be resolved past the release", () => {
  const late = Compiled.raw('insert late');

  /** Kysely's own `db.transaction()` without a frame: acquire, begin, the statement (not awaited), commit, release; then the next caller gets the connection. */
  async function released(send: (lease: DatabaseConnection) => Promise<unknown>) {
    const gate = Promise.withResolvers<void>();
    const inner = stub({ context: waiting(() => gate.promise) });
    const first = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(first, {});
    const pending = send(first).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    await inner.marmeon.commitTransaction(first);
    await inner.marmeon.releaseConnection(first);
    const next = await inner.marmeon.acquireConnection();

    await inner.marmeon.beginTransaction(next, {});
    gate.resolve();
    const error = await pending;

    await inner.marmeon.commitTransaction(next);
    await inner.marmeon.releaseConnection(next);

    return { inner, error };
  }

  it('is refused and never runs in the transaction of the next caller on the same connection', async () => {
    const { inner, error } = await released((lease) => lease.executeQuery(late));

    expect(error).toBeInstanceOf(TransactionError);
    expect((error as Error).message).toContain('was released');
    expect(inner.sent).toEqual(['begin', 'commit', 'begin', 'commit']);
  });

  it('refuses a stream of it the same way', async () => {
    const { inner, error } = await released(async (lease) => {
      for await (const chunk of lease.streamQuery(late, 1)) void chunk;
    });

    expect(error).toBeInstanceOf(TransactionError);
    expect(inner.sent).toEqual(['begin', 'commit', 'begin', 'commit']);
  });

  it('is refused at once when it is sent after the release', async () => {
    const inner = stub({ context: waiting(() => Promise.resolve()) });
    const lease = await inner.marmeon.acquireConnection();

    await inner.marmeon.releaseConnection(lease);
    await expect(lease.executeQuery(Compiled.raw('select 1'))).rejects.toThrow(TransactionError);
    expect(inner.sent).toEqual([]);
  });
});

/** The first statement a schema load sends (to hold it there). */
async function firstCatalogQuery(): Promise<string> {
  const sent: string[] = [];

  await new SchemaMetadata('sqlite', 'default', false).refresh({
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      sent.push(query.sql);

      return { rows: [] };
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {},
  });

  return sent[0]!;
}
