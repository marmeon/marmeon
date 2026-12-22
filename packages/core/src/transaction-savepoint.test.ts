import { describe, expect, it, vi } from 'vitest';
import { err } from './result.ts';
import {
  addAfterCommitOf,
  afterCommit,
  afterRollback,
  afterTransactionEnds,
  currentTransaction,
  errOfRollback,
  inTransaction,
  leftTransactionOf,
  outsideTransaction,
  refuseSavepointOutside,
  rollBackOnErr,
  runInSavepoint,
  runTransaction,
  TransactionError,
  TransactionFinishedError,
  type TransactionFrame,
} from './transaction-context.ts';

const owner = {};
const boom = new Error('level rolled back');

/** A transaction on `owner`'s connection whose callback gets its frame (the host of a savepoint level). */
const inTransactionOn = (body: (frame: TransactionFrame) => Promise<unknown>) => runTransaction(owner, 'conn', body);

describe('runInSavepoint', () => {
  it('drops after-commit work registered in a savepoint that rejects, and the outer commit does not run it', async () => {
    const committed = vi.fn();

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await afterCommit(committed);
        throw boom;
      }).catch(() => undefined);
    });

    expect(committed).not.toHaveBeenCalled();
  });

  it('drops after-commit work of a nested transaction that committed inside a savepoint that then rejects', async () => {
    const committed = vi.fn();

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await runTransaction(owner, 'conn', () => afterCommit(committed));
        throw boom;
      }).catch(() => undefined);
    });

    expect(committed).not.toHaveBeenCalled();
  });

  it('runs after-rollback work, directly and of a nested transaction, once when it rejects, outside any transaction', async () => {
    const calls: { name: string; inside: boolean }[] = [];
    const note = (name: string) => () => void calls.push({ name, inside: inTransaction() });
    let settled = false;

    await inTransactionOn(async (frame) => {
      const level = runInSavepoint(frame, async () => {
        await afterRollback(note('direct'));
        await runTransaction(owner, 'conn', () => afterRollback(note('nested')));
        throw boom;
      }).finally(() => void (settled = true));

      await expect(level).rejects.toBe(boom);
      expect(settled).toBe(true);
      expect(calls).toEqual([
        { name: 'direct', inside: false },
        { name: 'nested', inside: false },
      ]);
    });

    // The outer commit does not run it again.
    expect(calls).toHaveLength(2);
  });

  it('hands both lists to the transaction around it when it resolves', async () => {
    const order: string[] = [];

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await afterCommit(() => void order.push('commit'));
        await afterRollback(() => void order.push('rollback'));
      });
      order.push('body end');
    });

    expect(order).toEqual(['body end', 'commit']);

    const rolledBack: string[] = [];

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await afterCommit(() => void rolledBack.push('commit'));
        await afterRollback(() => void rolledBack.push('rollback'));
      });
      throw boom;
    }).catch(() => undefined);

    expect(rolledBack).toEqual(['rollback']);
  });

  it('hands both lists of a nested transaction that committed inside a resolving savepoint to the transaction around it', async () => {
    const order: string[] = [];

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, () =>
        runTransaction(owner, 'conn', async () => {
          await afterCommit(() => void order.push('commit'));
          await afterRollback(() => void order.push('rollback'));
        }),
      );
      order.push('body end');
    });

    expect(order).toEqual(['body end', 'commit']);

    const rolledBack: string[] = [];

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, () =>
        runTransaction(owner, 'conn', async () => {
          await afterCommit(() => void rolledBack.push('commit'));
          await afterRollback(() => void rolledBack.push('rollback'));
        }),
      );
      throw boom;
    }).catch(() => undefined);

    expect(rolledBack).toEqual(['rollback']);
  });

  it('drops the after-commit work of an inner savepoint that resolved when the outer one rejects', async () => {
    const committed = vi.fn();
    const rolledBack = vi.fn();

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await runInSavepoint(frame, async () => {
          await afterCommit(committed);
          await afterRollback(rolledBack);
        });
        throw boom;
      }).catch(() => undefined);
    });

    expect(committed).not.toHaveBeenCalled();
    expect(rolledBack).toHaveBeenCalledTimes(1);
  });

  it('throws a SuppressedError for failing after-rollback work, and rethrows a RolledBackOnErr that the err can be read from', async () => {
    const failure = new Error('cleanup failed');

    await inTransactionOn(async (frame) => {
      const suppressed = await runInSavepoint(frame, async () => {
        await afterRollback(() => {
          throw failure;
        });
        throw boom;
      }).catch((error: unknown) => error);

      expect(suppressed).toBeInstanceOf(SuppressedError);
      expect((suppressed as SuppressedError).suppressed).toBe(boom);
      expect((suppressed as SuppressedError).error).toBe(failure);

      const result = err({ kind: 'nope' });
      const thrown = await runInSavepoint(frame, async () => rollBackOnErr(result)).catch((error: unknown) => error);

      expect(thrown).not.toBeInstanceOf(SuppressedError);
      expect(errOfRollback(thrown)).toBe(result);
    });
  });

  it('wraps several failing after-rollback work in an AggregateError, and throws the failure of an err rollback itself', async () => {
    const first = new Error('first failed');
    const second = new Error('second failed');
    const failing = (error: Error) => () => {
      throw error;
    };

    await inTransactionOn(async (frame) => {
      const suppressed = await runInSavepoint(frame, async () => {
        await afterRollback(failing(first));
        await afterRollback(failing(second));
        throw boom;
      }).catch((error: unknown) => error);

      expect(suppressed).toBeInstanceOf(SuppressedError);
      expect(((suppressed as SuppressedError).error as AggregateError).errors).toEqual([first, second]);
      expect((suppressed as SuppressedError).suppressed).toBe(boom);

      const single = await runInSavepoint(frame, async () => {
        await afterRollback(failing(first));

        return rollBackOnErr(err({ kind: 'nope' }));
      }).catch((error: unknown) => error);

      expect(single).toBe(first);

      const several = await runInSavepoint(frame, async () => {
        await afterRollback(failing(first));
        await afterRollback(failing(second));

        return rollBackOnErr(err({ kind: 'nope' }));
      }).catch((error: unknown) => error);

      expect(several).toBeInstanceOf(AggregateError);
      expect((several as AggregateError).errors).toEqual([first, second]);
    });
  });

  it('just runs the body outside any transaction, and afterCommit inside runs at once', async () => {
    const committed = vi.fn();

    await expect(
      runInSavepoint(undefined, async () => {
        await afterCommit(committed);

        return 'done';
      }),
    ).resolves.toBe('done');
    expect(committed).toHaveBeenCalledTimes(1);
  });

  it('just runs the body when its host transaction is finished, without a scope', async () => {
    let host!: TransactionFrame;

    await inTransactionOn(async (frame) => void (host = frame));
    const committed = vi.fn();

    await expect(runInSavepoint(host, async () => 'done')).resolves.toBe('done');
    await runInSavepoint(host, () => afterCommit(committed));
    expect(committed).toHaveBeenCalledTimes(1);
  });

  it('sends work registered from its call chain after it ended to the level around it, also after a rollback', async () => {
    const order: string[] = [];

    await inTransactionOn(async (frame) => {
      let late!: Promise<void>;

      await runInSavepoint(frame, async () => {
        late = new Promise<void>((resolve) => setImmediate(resolve)).then(() => afterCommit(() => void order.push('resolved')));
      });
      await late;
      order.push('body end');
    });
    expect(order).toEqual(['body end', 'resolved']);

    const rejected: string[] = [];

    await inTransactionOn(async (frame) => {
      let late!: Promise<void>;

      await runInSavepoint(frame, async () => {
        late = new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
          afterCommit(() => void rejected.push('rejected')),
        );
        throw boom;
      }).catch(() => undefined);
      await late;
      rejected.push('body end');
    });
    expect(rejected).toEqual(['body end', 'rejected']);
  });

  it('sends after-rollback work registered from its call chain after it ended to the level around it', async () => {
    const calls: string[] = [];

    await inTransactionOn(async (frame) => {
      let late!: Promise<void>;

      await runInSavepoint(frame, async () => {
        late = new Promise<void>((resolve) => setImmediate(resolve)).then(() => afterRollback(() => void calls.push('late')));
      });
      await late;
      expect(calls).toEqual([]);
      throw boom;
    }).catch(() => undefined);

    expect(calls).toEqual(['late']);
  });

  it('drops addAfterCommitOf(frame) work when the savepoint rejects, also from a transaction of another owner inside it', async () => {
    const direct = vi.fn();
    const nested = vi.fn();
    const kept = vi.fn();

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        addAfterCommitOf(frame, direct);
        await runTransaction({}, 'other', async () => addAfterCommitOf(frame, nested));
        throw boom;
      }).catch(() => undefined);
      addAfterCommitOf(frame, kept);
    });

    expect(direct).not.toHaveBeenCalled();
    expect(nested).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it('drops what a transaction of another connection registers for itself inside a level of the host, and what a probe registers directly', async () => {
    const afterCommitOfN = vi.fn();
    const forHost = vi.fn();
    const rolledBack = vi.fn();

    await inTransactionOn(async (host) => {
      await runTransaction({}, 'other', async () => {
        await runInSavepoint(host, async () => {
          await afterCommit(afterCommitOfN);
          await afterRollback(rolledBack);
          addAfterCommitOf(host, forHost);
          throw boom;
        }).catch(() => undefined);
      });
    });

    expect(afterCommitOfN).not.toHaveBeenCalled();
    expect(forHost).not.toHaveBeenCalled();
    expect(rolledBack).toHaveBeenCalledTimes(1);
  });

  it('drops what a nested transaction of the host committed inside a level opened from another connection, and runs its after-rollback work once', async () => {
    const committed = vi.fn();
    const rolledBack = vi.fn();

    await inTransactionOn(async (host) => {
      await runTransaction({}, 'other', async () => {
        await runInSavepoint(host, async () => {
          await runTransaction(owner, 'conn', async () => {
            await afterCommit(committed);
            await afterRollback(rolledBack);
          });
          throw boom;
        }).catch(() => undefined);
      });
    });

    expect(committed).not.toHaveBeenCalled();
    expect(rolledBack).toHaveBeenCalledTimes(1);
  });

  it('does not let a level of another connection gate work that addAfterCommitOf registers for the host', async () => {
    const forHost = vi.fn();

    await inTransactionOn(async (host) => {
      await runTransaction({}, 'other', async (other) => {
        await runInSavepoint(other, async () => {
          addAfterCommitOf(host, forHost);
          throw boom;
        }).catch(() => undefined);
      });
    });

    expect(forHost).toHaveBeenCalledTimes(1);
  });

  it('hands work for the host of a resolved level to the level around it, and to the host when there is none', async () => {
    const dropped = vi.fn();
    const kept = vi.fn();

    await inTransactionOn(async (host) => {
      await runInSavepoint(host, async () => {
        await runInSavepoint(host, async () => addAfterCommitOf(host, dropped));
        throw boom;
      }).catch(() => undefined);
      await runInSavepoint(host, async () => addAfterCommitOf(host, kept));
      expect(kept).not.toHaveBeenCalled();
    });

    expect(dropped).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it("sends work for the host registered from a level's call chain after it ended to the level around it", async () => {
    const lateOfRejected = vi.fn();
    const lateOfResolved = vi.fn();
    const droppedByOuter = vi.fn();

    await inTransactionOn(async (host) => {
      let late!: Promise<void>;

      await runInSavepoint(host, async () => {
        late = new Promise<void>((resolve) => setImmediate(resolve)).then(() => addAfterCommitOf(host, lateOfRejected));
        throw boom;
      }).catch(() => undefined);
      await late;
      expect(lateOfRejected).not.toHaveBeenCalled();

      await runInSavepoint(host, async () => {
        let inner!: Promise<void>;

        await runInSavepoint(host, async () => {
          inner = new Promise<void>((resolve) => setImmediate(resolve)).then(() => addAfterCommitOf(host, lateOfResolved));
        });
        await inner;
        addAfterCommitOf(host, droppedByOuter);
        throw boom;
      }).catch(() => undefined);
    });

    expect(lateOfRejected).toHaveBeenCalledTimes(1);
    // The late work of the inner level joined the outer level, which then rejected.
    expect(lateOfResolved).not.toHaveBeenCalled();
    expect(droppedByOuter).not.toHaveBeenCalled();
  });

  it('sends work registered from the call chain of a resolved inner level after it ended to the level around it', async () => {
    const lateCommit = vi.fn();
    const lateRollback = vi.fn();

    await inTransactionOn(async (host) => {
      await runInSavepoint(host, async () => {
        let late!: Promise<void>;

        await runInSavepoint(host, async () => {
          late = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
            await afterCommit(lateCommit);
            await afterRollback(lateRollback);
          });
        });
        await late;
        throw boom;
      }).catch(() => undefined);
    });

    expect(lateCommit).not.toHaveBeenCalled();
    expect(lateRollback).toHaveBeenCalledTimes(1);
  });

  it("drops work for the host that a level on the host registered inside another connection's transaction when the level around it rejects", async () => {
    const z = vi.fn();
    const kept = vi.fn();

    await inTransactionOn(async (host) => {
      await runInSavepoint(host, async () => {
        await runTransaction({}, 'other', () => runInSavepoint(host, async () => addAfterCommitOf(host, z)));
        throw boom;
      }).catch(() => undefined);
      await runInSavepoint(host, () =>
        runTransaction({}, 'other', () => runInSavepoint(host, async () => addAfterCommitOf(host, kept))),
      );
    });

    expect(z).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it("sends work for the host registered late from a level opened inside another connection's transaction to the level around it", async () => {
    const z = vi.fn();
    const late = vi.fn();

    await inTransactionOn(async (host) => {
      let timer!: Promise<void>;

      await runInSavepoint(host, async () => {
        await runTransaction({}, 'other', async () => {
          await runInSavepoint(host, async () => {
            timer = new Promise<void>((resolve) => setImmediate(resolve)).then(() => addAfterCommitOf(host, z));
          });
        });
        await timer;
        throw boom;
      }).catch(() => undefined);
      await runTransaction({}, 'other', async () => {
        await runInSavepoint(host, async () => {
          timer = new Promise<void>((resolve) => setImmediate(resolve)).then(() => addAfterCommitOf(host, late));
        });
        await timer;
      });
    });

    expect(z).not.toHaveBeenCalled();
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('throws a TransactionError for an open host the call chain is not in, and leaves the work of the level it left alone', async () => {
    const outer = vi.fn();
    const outside = vi.fn();
    let body = 0;

    await inTransactionOn(async (host) => {
      await runInSavepoint(host, async () => {
        await afterCommit(outer);
        await expect(
          outsideTransaction(() =>
            runInSavepoint(host, async () => {
              body++;
              await afterCommit(outside);
            }),
          ),
        ).rejects.toBeInstanceOf(TransactionError);
      });
    });

    expect(body).toBe(0);
    expect(outer).toHaveBeenCalledTimes(1);
    expect(outside).not.toHaveBeenCalled();
  });

  it('throws a TransactionError for an open host from another call chain without a transaction', async () => {
    let host!: TransactionFrame;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const running = inTransactionOn(async (frame) => {
      host = frame;
      await gate;
    });

    await expect(runInSavepoint(host, async () => 'ran')).rejects.toBeInstanceOf(TransactionError);
    await runTransaction({}, 'other', () =>
      expect(runInSavepoint(host, async () => 'ran')).rejects.toBeInstanceOf(TransactionError),
    );
    release();
    await running;
  });

  it('refuseSavepointOutside throws a TransactionError for an open host the call chain is not in, and not for one it is in or none', async () => {
    let host!: TransactionFrame;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const running = inTransactionOn(async (frame) => {
      host = frame;
      expect(() => refuseSavepointOutside(frame)).not.toThrow();
      await gate;
    });

    expect(() => refuseSavepointOutside(undefined)).not.toThrow();
    expect(() => refuseSavepointOutside(host)).toThrow(TransactionError);
    release();
    await running;
    expect(() => refuseSavepointOutside(host)).not.toThrow();
  });

  it('handles work for the host and of the call chain by the transaction the level was opened in, not by the host', async () => {
    const forHost = vi.fn();
    const forHostLate = vi.fn();
    const own = vi.fn();
    const ownRolledBack = vi.fn();
    let inside: TransactionFrame | undefined;

    await inTransactionOn(async (host) => {
      let timer!: Promise<void>;

      await runTransaction({}, 'other', async (other) => {
        await runInSavepoint(host, async () => {
          inside = currentTransaction();
          expect(inside).toBe(other);
          addAfterCommitOf(host, forHost);
          timer = new Promise<void>((resolve) => setImmediate(resolve)).then(() => addAfterCommitOf(host, forHostLate));
          await afterCommit(own);
          await afterRollback(ownRolledBack);
        });
        await timer;
        throw boom;
      }).catch(() => undefined);
    });

    // The level resolved: what is for the host reaches the host, what the call chain registered for itself belongs to
    // the other connection's transaction, which rolled back.
    expect(forHost).toHaveBeenCalledTimes(1);
    expect(forHostLate).toHaveBeenCalledTimes(1);
    expect(own).not.toHaveBeenCalled();
    expect(ownRolledBack).toHaveBeenCalledTimes(1);
  });

  it("drops work for the host of two nested levels on the host inside another connection's transaction when the outer rejects", async () => {
    const dropped = vi.fn();

    await inTransactionOn(async (host) => {
      await runTransaction({}, 'other', async () => {
        await runInSavepoint(host, async () => {
          await runInSavepoint(host, async () => addAfterCommitOf(host, dropped));
          throw boom;
        }).catch(() => undefined);
      });
    });

    expect(dropped).not.toHaveBeenCalled();
  });

  it('drops the work for the transaction of a level inside a level of another host when that transaction rolls back', async () => {
    const forInner = vi.fn();

    await inTransactionOn(async (host) => {
      await runInSavepoint(host, async () => {
        await runTransaction({}, 'other', async (other) => {
          await runInSavepoint(other, async () => addAfterCommitOf(other, forInner));
          throw boom;
        }).catch(() => undefined);
      });
    });

    // The transaction rolled back and takes the work with it, although the level on the host around it resolved.
    expect(forInner).not.toHaveBeenCalled();
  });

  it("runs work for the host of two nested levels on the host inside another connection's transaction once when both resolve and that transaction rolls back", async () => {
    const forHost = vi.fn();

    await inTransactionOn(async (host) => {
      await runTransaction({}, 'other', async () => {
        await runInSavepoint(host, () => runInSavepoint(host, async () => addAfterCommitOf(host, forHost)));
        throw boom;
      }).catch(() => undefined);
      expect(forHost).not.toHaveBeenCalled();
    });

    expect(forHost).toHaveBeenCalledTimes(1);
  });

  it('keeps work for a transaction registered in a level on that transaction inside a level of its host that rejects, until that transaction commits', async () => {
    const forInner = vi.fn();

    await inTransactionOn(async (host) => {
      await runTransaction({}, 'other', async (other) => {
        await runInSavepoint(host, async () => {
          await runInSavepoint(other, async () => addAfterCommitOf(other, forInner));
          throw boom;
        }).catch(() => undefined);
      });
      expect(forInner).not.toHaveBeenCalled();
    });

    // The work belongs to the other transaction, which committed into the host.
    expect(forInner).toHaveBeenCalledTimes(1);
  });

  it('throws a TransactionError, not a TransactionFinishedError, from addAfterCommitOf for a held transaction from the chain of another one', async () => {
    const work = vi.fn();
    let host!: TransactionFrame;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const running = inTransactionOn(async (frame) => {
      host = frame;
      await gate;
    });
    let thrown: unknown;

    await runTransaction({}, 'other', async () => {
      try {
        addAfterCommitOf(host, work);
      } catch (error) {
        thrown = error;
      }
    });
    release();
    await running;

    expect(thrown).toBeInstanceOf(TransactionError);
    expect(thrown).not.toBeInstanceOf(TransactionFinishedError);
    expect(work).not.toHaveBeenCalled();
  });

  it('throws a TransactionFinishedError for after-rollback work of a level that was not awaited and resolves after its transaction finished', async () => {
    const rolledBack = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let level!: Promise<unknown>;

    await inTransactionOn(async (host) => {
      level = runInSavepoint(host, async () => {
        await afterRollback(rolledBack);
        await gate;
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    release();

    await expect(level).resolves.toBeInstanceOf(TransactionFinishedError);
    expect(rolledBack).not.toHaveBeenCalled();
  });

  it('throws a TransactionFinishedError for work for the host of a level that was not awaited and resolves after the host finished', async () => {
    const forHost = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let level!: Promise<unknown>;

    await inTransactionOn(async (host) => {
      level = runInSavepoint(host, async () => {
        addAfterCommitOf(host, forHost);
        await gate;
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    release();

    await expect(level).resolves.toBeInstanceOf(TransactionFinishedError);
    expect(forHost).not.toHaveBeenCalled();
  });

  it('keeps the transactions that outsideTransaction() stepped out of visible inside a level', async () => {
    const other = {};
    let seen: TransactionFrame | undefined;
    let outer!: TransactionFrame;

    await inTransactionOn(async (frame) => {
      outer = frame;
      await outsideTransaction(() =>
        runTransaction(other, 'other', (inner) => runInSavepoint(inner, async () => void (seen = leftTransactionOf(owner)))),
      );
    });

    expect(seen).toBe(outer);
  });

  it('throws a TransactionFinishedError when a level that was not awaited resolves after its transaction finished', async () => {
    const committed = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let level!: Promise<unknown>;

    await inTransactionOn(async (host) => {
      level = runInSavepoint(host, async () => {
        await afterCommit(committed);
        await gate;
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    release();

    await expect(level).resolves.toBeInstanceOf(TransactionFinishedError);
    expect(committed).not.toHaveBeenCalled();
  });

  it('runs the body without a scope when the host is finished, inside an open transaction of its own', async () => {
    let finished!: TransactionFrame;

    await inTransactionOn(async (frame) => void (finished = frame));
    const committed = vi.fn();
    const rolledBack = vi.fn();

    await inTransactionOn(async () => {
      await runInSavepoint(finished, async () => {
        await afterCommit(committed);
        await afterRollback(rolledBack);
        throw boom;
      }).catch(() => undefined);
      expect(rolledBack).not.toHaveBeenCalled();
    });

    // No level was opened, so the work belongs to the transaction around.
    expect(committed).toHaveBeenCalledTimes(1);
    expect(rolledBack).not.toHaveBeenCalled();
  });

  it('throws a TransactionError, not a TransactionFinishedError, from addAfterCommitOf for an open transaction off the call chain', async () => {
    const work = vi.fn();
    let thrown: unknown;

    await inTransactionOn(async (offChain) => {
      await runTransaction({}, 'other', async () => {
        // Leave the call chain of `offChain` by registering from a context that never ran inside it.
        await outsideTransaction(async () => {
          try {
            addAfterCommitOf(offChain, work);
          } catch (error) {
            thrown = error;
          }
        });
      });
    });

    expect(thrown).toBeInstanceOf(TransactionError);
    expect(thrown).not.toBeInstanceOf(TransactionFinishedError);
    expect(work).not.toHaveBeenCalled();
  });

  it('throws a TransactionFinishedError from addAfterCommitOf for a finished transaction of the call chain', async () => {
    const work = vi.fn();

    await runTransaction(owner, 'conn', async () => {
      let late!: Promise<void>;
      let frame!: TransactionFrame;

      await runTransaction({}, 'other', async () => {
        frame = currentTransaction()!;
        late = new Promise<void>((resolve) => setImmediate(resolve)).then(() => addAfterCommitOf(frame, work));
      });
      await expect(late).rejects.toBeInstanceOf(TransactionFinishedError);
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('throws a TransactionError from addAfterCommitOf when the transaction is not in the call chain', async () => {
    let finished!: TransactionFrame;

    await inTransactionOn(async (frame) => void (finished = frame));
    const work = vi.fn();

    expect(() => addAfterCommitOf(finished, work)).toThrow(TransactionError);
    await runTransaction({}, 'other', async () => {
      expect(() => addAfterCommitOf(finished, work)).toThrow(TransactionError);
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('runs afterCommit at once inside outsideTransaction() within a savepoint', async () => {
    const committed = vi.fn();

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await outsideTransaction(() => afterCommit(committed));
        expect(committed).toHaveBeenCalledTimes(1);
        expect(currentTransaction()).toBeDefined();
      });
    });
  });

  it('rejects with the error of the body when nothing was registered', async () => {
    await inTransactionOn(async (frame) => {
      await expect(runInSavepoint(frame, () => Promise.reject(boom))).rejects.toBe(boom);
    });
  });

  it('keeps after-commit work in its registration order when addAfterCommitOf and afterCommit of one level reach the same transaction', async () => {
    const seen: string[] = [];

    await inTransactionOn((host) =>
      runInSavepoint(host, async () => {
        addAfterCommitOf(host, () => seen.push('index'));
        await afterCommit(() => seen.push('sync'));
      }),
    );

    expect(seen).toEqual(['index', 'sync']);
  });

  it('keeps after-commit work in its registration order also when the two reach the transaction on different paths', async () => {
    const seen: string[] = [];

    await inTransactionOn((host) =>
      runTransaction({}, 'other', () =>
        runInSavepoint(host, async () => {
          await afterCommit(() => seen.push('b'));
          addAfterCommitOf(host, () => seen.push('a'));
        }),
      ),
    );

    expect(seen).toEqual(['b', 'a']);
  });

  it('keeps the order of after-commit work and of after-rollback work across a committed nested transaction', async () => {
    const committed: string[] = [];
    const rolledBack: string[] = [];

    await inTransactionOn(async () => {
      await afterCommit(() => committed.push('x'));
      await afterRollback(() => rolledBack.push('x'));
      await runTransaction(owner, 'conn', async () => {
        await afterCommit(() => committed.push('y'));
        await afterRollback(() => rolledBack.push('y'));
      });
      await afterCommit(() => committed.push('z'));
      await afterRollback(() => rolledBack.push('z'));
    });
    await inTransactionOn(async () => {
      await afterRollback(() => rolledBack.push('x'));
      await runTransaction(owner, 'conn', () => afterRollback(() => rolledBack.push('y')));
      await afterRollback(() => rolledBack.push('z'));
      throw boom;
    }).catch(() => undefined);

    expect(committed).toEqual(['x', 'y', 'z']);
    expect(rolledBack).toEqual(['x', 'y', 'z']);
  });

  it('appends registrations without sorting the list again', async () => {
    const sort = vi.spyOn(Array.prototype, 'sort');
    let sorted = -1;

    try {
      await inTransactionOn(async () => {
        for (let i = 0; i < 2000; i++) await afterCommit(() => undefined);
        sorted = sort.mock.calls.length;
      });
    } finally {
      sort.mockRestore();
    }

    expect(sorted).toBe(0);
  });

  it('drops work for a host that a transaction handed to the host, when the transaction around the level it ran in rolls back', async () => {
    const work = vi.fn();

    await inTransactionOn(async (outer) => {
      await runTransaction({}, 'g', async () => {
        await runInSavepoint(outer, () =>
          runTransaction({}, 'h', (host) => runInSavepoint(host, async () => addAfterCommitOf(host, work))),
        );
        throw boom;
      }).catch(() => undefined);
    });

    expect(work).not.toHaveBeenCalled();
  });

  it('hands work for the host over without going through the whole list each time', async () => {
    const levels = 1000;
    const push = vi.spyOn(Array.prototype, 'push');
    let pushed = -1;

    try {
      await inTransactionOn(async (host) => {
        for (let i = 0; i < levels; i++) {
          await runInSavepoint(host, async () => {
            addAfterCommitOf(host, () => undefined);
            await afterCommit(() => undefined);
          });
        }

        pushed = push.mock.calls.length;
      });
    } finally {
      push.mockRestore();
    }

    // Each hand-over touches the few entries newer than the one it brings, not every entry registered so far.
    expect(pushed).toBeLessThan(levels * 20);
  });

  it('keeps registration order when work for the host and work of the level are interleaved', async () => {
    const seen: string[] = [];

    await inTransactionOn((host) =>
      runInSavepoint(host, async () => {
        addAfterCommitOf(host, () => seen.push('a'));
        await afterCommit(() => seen.push('b'));
        addAfterCommitOf(host, () => seen.push('c'));
        await afterCommit(() => seen.push('d'));
        addAfterCommitOf(host, () => seen.push('e'));
      }),
    );

    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('a savepoint level that ends after the transaction its call chain is in', () => {
  const other = {};
  const settle = (work: Promise<unknown>) =>
    work.then(
      () => undefined,
      (error: unknown) => error,
    );
  const register = (log: string[]) => {
    void afterCommit(() => void log.push('commit'));
    void afterRollback(() => void log.push('rollback'));
    void afterTransactionEnds((outcome) => void log.push(`end:${outcome}`));
  };
  const committed = ['commit', 'end:committed'];
  const rolledBack = ['rollback', 'end:rolled back'];

  it.each([
    ['after-commit work once, after its commit', false, committed],
    ['and undoes it when that one rolled back', true, rolledBack],
  ])(
    'hands work of a level on default to default when the transaction on another connection it began in has committed: %s',
    async (_name, fails, expected) => {
      const log: string[] = [];
      const ended = Promise.withResolvers<void>();
      let late!: Promise<void>;

      await settle(
        inTransactionOn(async (frame) => {
          await runTransaction(other, 'other', async () => {
            // Registered while the other transaction is open: once it has ended, `afterCommit()` in its call chain is refused.
            late = runInSavepoint(frame, async () => {
              register(log);
              await ended.promise;
            });
            late.catch(() => undefined);
          });
          ended.resolve();
          await late;
          log.push('outer ending');
          if (fails) throw boom;
        }),
      );

      expect(log).toEqual(['outer ending', ...expected]);
    },
  );

  it('drops the work of a level on another connection begun in a level on default that rolled back', async () => {
    const log: string[] = [];
    const rolled = Promise.withResolvers<void>();
    let late!: Promise<void>;

    await inTransactionOn(async (frame) => {
      await runTransaction(other, 'other', async (otherFrame) => {
        await settle(
          runInSavepoint(frame, async () => {
            late = runInSavepoint(otherFrame, async () => {
              await rolled.promise;
              register(log);
            });
            throw boom;
          }),
        );
        rolled.resolve();
        await late;
      });
      log.push('outer ending');
    });

    expect(log).toEqual(['outer ending', ...rolledBack]);
  });

  it("names the host, not the open transaction of the call chain, when the host's work has nowhere left to go", async () => {
    const work = vi.fn();
    const started = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    let late!: Promise<unknown>;

    await inTransactionOn(async (host) => {
      late = runTransaction(other, 'other', async () => {
        const level = settle(
          runInSavepoint(host, async () => {
            addAfterCommitOf(host, work);
            started.resolve();
            await ended.promise;
          }),
        );

        return level;
      });
      await started.promise;
    });
    ended.resolve();
    const error = await late;

    expect(error).toBeInstanceOf(TransactionFinishedError);
    expect((error as TransactionFinishedError).connection).toBe('conn');
    expect((error as Error).message).toContain('was committed');
    expect(work).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'a refused late level still runs its end work, and throws an AggregateError when that fails too (end work fails: %s)',
    async (endFails) => {
      const log: string[] = [];
      const failure = new Error('cleanup failed');
      const ended = Promise.withResolvers<void>();
      let late!: Promise<unknown>;

      await inTransactionOn(async (frame) => {
        late = settle(
          runInSavepoint(frame, async () => {
            register(log);
            if (endFails)
              void afterTransactionEnds(() => {
                throw failure;
              });
            await ended.promise;
          }),
        );
      });
      ended.resolve();
      const error = await late;

      // The end work depends on no outcome that is left, so it runs; the rest is refused.
      expect(log).toEqual(['end:committed']);

      if (endFails) {
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors).toEqual([expect.any(TransactionFinishedError), failure]);
      } else expect(error).toBeInstanceOf(TransactionFinishedError);
    },
  );
});
