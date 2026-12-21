import { describe, expect, it } from 'vitest';
import {
  addAfterCommitOf,
  afterCommit,
  afterRollback,
  afterTransactionEnds,
  endLevelHold,
  holdInLevels,
  inTransaction,
  openLevelHold,
  runInSavepoint,
  runTransaction,
  TransactionError,
  TransactionFinishedError,
  type LevelHold,
  type TransactionFrame,
} from './transaction-context.ts';

const owner = {};
const other = {};
const boom = new Error('rolled back');

const inTransactionOn = <R>(body: (frame: TransactionFrame) => Promise<R>) => runTransaction(owner, 'conn', body);

/** A transaction nested in the current one on the same connection, held by `holds` like the driver does at the begin of its savepoint. */
const heldNested = <R>(holds: readonly LevelHold[], body: (frame: TransactionFrame) => Promise<R>) =>
  runTransaction(owner, 'conn', (frame) => {
    holdInLevels(frame, holds);

    return body(frame);
  });

/** Counts calls and records whether each ran inside a transaction. */
function counter(log?: string[], name = 'work') {
  const state = { calls: 0, inside: [] as boolean[] };

  return {
    state,
    run: () => {
      state.calls++;
      state.inside.push(inTransaction());
      log?.push(name);
    },
  };
}

describe('LevelHold', () => {
  it('after-commit work of a nested transaction that committed above a level hold that then rolls back is dropped, also when the outer transaction commits', async () => {
    const hold = openLevelHold();
    const nested = counter();
    const outer = counter();

    await inTransactionOn(async () => {
      await afterCommit(outer.run);
      await heldNested([hold], () => afterCommit(nested.run));
      endLevelHold(hold, 'rolled back');
    });

    expect(outer.state.calls).toBe(1);
    expect(nested.state.calls).toBe(0);
  });

  it("its after-rollback work does not run at the hold's rollback; it runs once after the outermost transaction ended, outside any transaction, also when that commits", async () => {
    const hold = openLevelHold();
    const rolled = counter();
    let afterHold = -1;

    await inTransactionOn(async () => {
      await heldNested([hold], () => afterRollback(rolled.run));
      endLevelHold(hold, 'rolled back');
      afterHold = rolled.state.calls;
    });

    expect(afterHold).toBe(0);
    expect(rolled.state.calls).toBe(1);
    expect(rolled.state.inside).toEqual([false]);
  });

  it('a hold that commits hands the work on: after-commit runs after the outer commit and not before; after-rollback runs once when the outer rolls back, and not after its commit', async () => {
    const log: string[] = [];
    const hold = openLevelHold();

    await inTransactionOn(async () => {
      await heldNested([hold], async () => {
        await afterCommit(() => void log.push('commit'));
        await afterRollback(() => void log.push('rollback'));
      });
      endLevelHold(hold, 'committed');
      log.push('before end');
    });

    expect(log).toEqual(['before end', 'commit']);

    const rolledBackLog: string[] = [];
    const second = openLevelHold();

    await inTransactionOn(async () => {
      await heldNested([second], async () => {
        await afterCommit(() => void rolledBackLog.push('commit'));
        await afterRollback(() => void rolledBackLog.push('rollback'));
      });
      endLevelHold(second, 'committed');
      throw boom;
    }).catch(() => undefined);

    expect(rolledBackLog).toEqual(['rollback']);
  });

  it('two holds (inner commits, outer rolls back): dropped', async () => {
    const inner = openLevelHold();
    const outer = openLevelHold();
    const nested = counter();

    await inTransactionOn(async () => {
      await heldNested([inner, outer], () => afterCommit(nested.run));
      endLevelHold(inner, 'committed');
      endLevelHold(outer, 'rolled back');
    });

    expect(nested.state.calls).toBe(0);
  });

  it('two holds (inner rolls back, outer commits): dropped, and the after-rollback work runs once after the outermost transaction', async () => {
    const inner = openLevelHold();
    const outer = openLevelHold();
    const nested = counter();
    const rolled = counter();
    let afterHolds = -1;

    await inTransactionOn(async () => {
      await heldNested([inner, outer], async () => {
        await afterCommit(nested.run);
        await afterRollback(rolled.run);
      });
      endLevelHold(inner, 'rolled back');
      endLevelHold(outer, 'committed');
      afterHolds = rolled.state.calls;
    });

    expect(nested.state.calls).toBe(0);
    expect(afterHolds).toBe(0);
    expect(rolled.state.calls).toBe(1);
  });

  it.each(['commit', 'rollback'] as const)(
    'a hold never ended counts as rolled back when the transaction it is held on finishes by a %s: after-commit dropped, after-rollback once',
    async (how) => {
      const hold = openLevelHold();
      const nested = counter();
      const rolled = counter();

      await inTransactionOn(async () => {
        await heldNested([hold], async () => {
          await afterCommit(nested.run);
          await afterRollback(rolled.run);
        });

        if (how === 'rollback') throw boom;
      }).catch(() => undefined);

      expect(nested.state.calls).toBe(0);
      expect(rolled.state.calls).toBe(1);
    },
  );

  describe('the destination finished before the hold ended', () => {
    /** Owner A transaction around one of owner B around the held one: the middle one ends, then the hold. Returns the calls seen when the hold ended. */
    const throughOtherConnection = async (
      middle: 'commit' | 'rollback',
      ended: 'committed' | 'rolled back',
      work: () => Promise<void>,
      calls: () => number,
    ) => {
      const hold = openLevelHold();
      let atHoldEnd = -1;

      await inTransactionOn(async () => {
        await runTransaction(other, 'other', async () => {
          await heldNested([hold], work);
          if (middle === 'rollback') throw boom;
        }).catch(() => undefined);
        endLevelHold(hold, ended);
        atHoldEnd = calls();
      });

      return atHoldEnd;
    };

    it('(a) the transaction around it committed, then the hold commits: after-commit runs once after the outer commit', async () => {
      const nested = counter();
      const atHoldEnd = await throughOtherConnection(
        'commit',
        'committed',
        () => afterCommit(nested.run),
        () => nested.state.calls,
      );

      expect(atHoldEnd).toBe(0);
      expect(nested.state.calls).toBe(1);
    });

    it('(b) the transaction around it rolled back, then the hold commits: after-commit dropped, after-rollback once at the end of the outer transaction', async () => {
      const nested = counter();
      const rolled = counter();
      const atHoldEnd = await throughOtherConnection(
        'rollback',
        'committed',
        async () => {
          await afterCommit(nested.run);
          await afterRollback(rolled.run);
        },
        () => rolled.state.calls,
      );

      expect(atHoldEnd).toBe(0);
      expect(nested.state.calls).toBe(0);
      expect(rolled.state.calls).toBe(1);
    });
  });

  it("end work (afterTransactionEnds) of a nested transaction in a hold that rolls back runs once with 'rolled back' after the outer transaction commits", async () => {
    const hold = openLevelHold();
    const outcomes: string[] = [];

    await inTransactionOn(async () => {
      await heldNested([hold], () => afterTransactionEnds((outcome) => void outcomes.push(outcome)));
      endLevelHold(hold, 'rolled back');
      expect(outcomes).toEqual([]);
    });

    expect(outcomes).toEqual(['rolled back']);
  });

  it('order is kept: work registered in the outer transaction, in the held one and then in the outer one again runs in that order', async () => {
    const log: string[] = [];
    const hold = openLevelHold();

    await inTransactionOn(async () => {
      await afterCommit(() => void log.push('x'));
      await heldNested([hold], () => afterCommit(() => void log.push('y')));
      endLevelHold(hold, 'committed');
      await afterCommit(() => void log.push('z'));
    });

    expect(log).toEqual(['x', 'y', 'z']);
  });

  it('addAfterCommitOf(outer, work) inside a held transaction is dropped when the hold rolls back, and runs when it commits', async () => {
    for (const outcome of ['rolled back', 'committed'] as const) {
      const hold = openLevelHold();
      const work = counter();

      await inTransactionOn(async (frame) => {
        await heldNested([hold], async () => addAfterCommitOf(frame, work.run));
        endLevelHold(hold, outcome);
      });

      expect(work.state.calls).toBe(outcome === 'committed' ? 1 : 0);
    }
  });

  it('runInSavepoint(outer, body, [hold]): work of the resolved level is dropped when the hold rolls back, and runs after the outer commit when it commits', async () => {
    for (const outcome of ['rolled back', 'committed'] as const) {
      const hold = openLevelHold();
      const work = counter();
      let afterHold = -1;

      await inTransactionOn(async (frame) => {
        await runInSavepoint(frame, () => afterCommit(work.run), [hold]);
        endLevelHold(hold, outcome);
        afterHold = work.state.calls;
      });

      expect(afterHold).toBe(0);
      expect(work.state.calls).toBe(outcome === 'committed' ? 1 : 0);
    }
  });

  it('runInSavepoint with a hold that already rolled back: work registered in the resolved level is dropped', async () => {
    const hold = openLevelHold();
    const work = counter();
    const rolled = counter();
    let afterLevel = -1;

    await inTransactionOn(async (frame) => {
      endLevelHold(hold, 'rolled back');
      await runInSavepoint(frame, async () => {
        await afterCommit(work.run);
        await afterRollback(rolled.run);
      }, [hold]);
      afterLevel = rolled.state.calls;
      // The hold already ended: a later end of it holds nothing back.
      endLevelHold(hold, 'committed');
    });

    expect(afterLevel).toBe(0);
    expect(work.state.calls).toBe(0);
    expect(rolled.state.calls).toBe(1);
  });

  it('a holder that rolled back marks work that reaches it later as undone', async () => {
    const hold = openLevelHold();
    const work = counter();
    const rolled = counter();

    await inTransactionOn(async () => {
      let registered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => (registered = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const nested = heldNested([hold], async () => {
        await afterCommit(work.run);
        await afterRollback(rolled.run);
        registered();
        await gate;
      });

      await started;
      endLevelHold(hold, 'rolled back');
      release();
      await nested;
    });

    expect(work.state.calls).toBe(0);
    expect(rolled.state.calls).toBe(1);
  });

  it('a failure of after-rollback work deferred by a hold is thrown by the outer transaction that committed; two failures give an AggregateError', async () => {
    const first = new Error('first');
    const second = new Error('second');
    const hold = openLevelHold();
    const single = inTransactionOn(async () => {
      await heldNested([hold], () =>
        afterRollback(() => {
          throw first;
        }),
      );
      endLevelHold(hold, 'rolled back');
    });

    await expect(single).rejects.toBe(first);

    const both = openLevelHold();
    const several = inTransactionOn(async () => {
      await heldNested([both], async () => {
        await afterRollback(() => {
          throw first;
        });
        await afterRollback(() => {
          throw second;
        });
      });
      endLevelHold(both, 'rolled back');
    });

    await expect(several).rejects.toSatisfy(
      (error) =>
        error instanceof AggregateError && error.errors.length === 2 && error.errors[0] === first && error.errors[1] === second,
    );
  });

  it('endLevelHold twice: the second call changes nothing', async () => {
    const hold = openLevelHold();
    const commit = counter();
    const rolled = counter();

    await inTransactionOn(async () => {
      await heldNested([hold], async () => {
        await afterCommit(commit.run);
        await afterRollback(rolled.run);
      });
      endLevelHold(hold, 'rolled back');
      endLevelHold(hold, 'committed');
      endLevelHold(hold, 'rolled back');
    });

    expect(commit.state.calls).toBe(0);
    expect(rolled.state.calls).toBe(1);
  });

  it('holdInLevels on a transaction without a same-owner parent throws a TransactionError', async () => {
    const hold = openLevelHold();

    await expect(runTransaction(owner, 'conn', async (frame) => holdInLevels(frame, [hold]))).rejects.toBeInstanceOf(
      TransactionError,
    );
    await expect(
      inTransactionOn(() => runTransaction(other, 'other', async (frame) => holdInLevels(frame, [hold]))),
    ).rejects.toBeInstanceOf(TransactionError);
  });

  it('a hold that ended committed holds nothing back: a level or transaction above it hands its work straight on', async () => {
    const hold = openLevelHold();
    const unit = counter();
    const nested = counter();
    let atEnd = -1;

    await inTransactionOn(async (frame) => {
      endLevelHold(hold, 'committed');
      await runInSavepoint(frame, () => afterCommit(unit.run), [hold]);
      await heldNested([hold], () => afterCommit(nested.run));
      atEnd = unit.state.calls + nested.state.calls;
    });

    expect(atEnd).toBe(0);
    expect(unit.state.calls).toBe(1);
    expect(nested.state.calls).toBe(1);
  });

  it('a hold that rolled back, ended again as committed, stays rolled back for the levels begun above it later', async () => {
    const hold = openLevelHold();
    const work = counter();

    await inTransactionOn(async (frame) => {
      endLevelHold(hold, 'rolled back');
      endLevelHold(hold, 'committed');
      await runInSavepoint(frame, () => afterCommit(work.run), [hold]);
    });

    expect(work.state.calls).toBe(0);
  });

  it('two holds, the outer one already rolled back: work of a nested transaction that committed above them is dropped when the inner one commits', async () => {
    const inner = openLevelHold();
    const outer = openLevelHold();
    const nested = counter();
    const rolled = counter();

    await inTransactionOn(async () => {
      endLevelHold(outer, 'rolled back');
      await heldNested([inner, outer], async () => {
        await afterCommit(nested.run);
        await afterRollback(rolled.run);
      });
      endLevelHold(inner, 'committed');
    });

    expect(nested.state.calls).toBe(0);
    expect(rolled.state.calls).toBe(1);
  });

  it('two holds, the outer one already rolled back: work of a level of runInSavepoint above them is dropped when the inner one commits', async () => {
    const inner = openLevelHold();
    const outer = openLevelHold();
    const work = counter();

    await inTransactionOn(async (frame) => {
      endLevelHold(outer, 'rolled back');
      await runInSavepoint(frame, () => afterCommit(work.run), [inner, outer]);
      endLevelHold(inner, 'committed');
    });

    expect(work.state.calls).toBe(0);
  });

  it.each([
    ['committed', 'committed', 1],
    ['committed', 'rolled back', 0],
    ['rolled back', 'committed', 0],
  ] as const)(
    'two holds, work for the outer transaction (addAfterCommitOf): inner %s, outer %s runs it %i times',
    async (innerEnd, outerEnd, calls) => {
      const inner = openLevelHold();
      const outer = openLevelHold();
      const work = counter();

      await inTransactionOn(async (frame) => {
        await heldNested([inner, outer], async () => addAfterCommitOf(frame, work.run));
        endLevelHold(inner, innerEnd);
        endLevelHold(outer, outerEnd);
      });

      expect(work.state.calls).toBe(calls);
    },
  );

  it('work for the outer transaction that a hold passes on goes around the levels on the connection, not outward: it survives a transaction of another connection that rolls back', async () => {
    const hold = openLevelHold();
    const work = counter();

    await inTransactionOn(async (frame) => {
      await runTransaction(other, 'other', async () => {
        await runInSavepoint(frame, () => heldNested([hold], async () => addAfterCommitOf(frame, work.run)));
        endLevelHold(hold, 'committed');
        throw boom;
      }).catch(() => undefined);
    });

    expect(work.state.calls).toBe(1);
  });

  describe('a held transaction begun in a level of runInSavepoint', () => {
    it.each(['resolves', 'rejects'] as const)(
      'its work and its work for the outer transaction go to that level when it %s',
      async (how) => {
        const hold = openLevelHold();
        const nested = counter();
        const forOuter = counter();

        await inTransactionOn(async (frame) => {
          await runInSavepoint(frame, async () => {
            await heldNested([hold], async () => {
              await afterCommit(nested.run);
              addAfterCommitOf(frame, forOuter.run);
            });
            endLevelHold(hold, 'committed');
            if (how === 'rejects') throw boom;
          }).catch(() => undefined);
        });

        expect(nested.state.calls).toBe(how === 'resolves' ? 1 : 0);
        expect(forOuter.state.calls).toBe(how === 'resolves' ? 1 : 0);
      },
    );
  });

  it('holdInLevels with no holds does nothing, also on a transaction without a parent', async () => {
    await expect(runTransaction(owner, 'conn', async (frame) => holdInLevels(frame, []))).resolves.toBeUndefined();
  });

  it('holdInLevels throws a TransactionFinishedError when the transaction it would hold on has finished', async () => {
    const hold = openLevelHold();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let late!: Promise<void>;

    await inTransactionOn(async () => {
      late = runTransaction(owner, 'conn', async (frame) => {
        await gate;
        holdInLevels(frame, [hold]);
      });
    });
    release();

    await expect(late).rejects.toBeInstanceOf(TransactionFinishedError);
  });

  it.each([
    ['rolled back', 0],
    ['committed', 1],
  ] as const)(
    'work for the outer transaction registered in a held level of runInSavepoint: the hold ending %s runs it %i times, after the outer commit',
    async (outcome, calls) => {
      const hold = openLevelHold();
      const work = counter();
      let atHoldEnd = -1;

      await inTransactionOn(async (frame) => {
        await runInSavepoint(frame, async () => addAfterCommitOf(frame, work.run), [hold]);
        endLevelHold(hold, outcome);
        atHoldEnd = work.state.calls;
      });

      expect(atHoldEnd).toBe(0);
      expect(work.state.calls).toBe(calls);
    },
  );

  it('a hold keeps one holder per destination, not one per level: many savepoint levels and nested transactions under one hold retain a bounded number of holders', async () => {
    const hold = openLevelHold();
    const log: string[] = [];

    await inTransactionOn(async (frame) => {
      for (let index = 0; index < 500; index++) {
        await runInSavepoint(frame, async () => undefined, [hold]);
        await heldNested([hold], async () => undefined);
      }

      await runInSavepoint(frame, () => afterCommit(() => void log.push('first')), [hold]);
      await runInSavepoint(frame, () => afterCommit(() => void log.push('second')), [hold]);

      expect(hold.holders.length).toBeLessThanOrEqual(2);
      endLevelHold(hold, 'committed');
      log.push('hold ended');
    });

    expect(log).toEqual(['hold ended', 'first', 'second']);
  });

  it('levels that share a holder are dropped together when the hold rolls back', async () => {
    const hold = openLevelHold();
    const work = counter();

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, () => afterCommit(work.run), [hold]);
      await runInSavepoint(frame, () => afterCommit(work.run), [hold]);
      endLevelHold(hold, 'rolled back');
    });

    expect(work.state.calls).toBe(0);
  });

  describe('two holds, a level opened in a transaction of another connection per row, both holds commit: the work of every row runs', () => {
    const rows = 3;
    const perRow = async (
      register: (frame: TransactionFrame, work: () => void, holds: LevelHold[]) => Promise<void>,
    ): Promise<number> => {
      const inner = openLevelHold();
      const outer = openLevelHold();
      const work = counter();

      await inTransactionOn(async (frame) => {
        for (let row = 0; row < rows; row++)
          await runTransaction(other, 'other', () => register(frame, work.run, [inner, outer]));
        endLevelHold(inner, 'committed');
        endLevelHold(outer, 'committed');
      });

      return work.state.calls;
    };

    it('runInSavepoint', async () => {
      expect(await perRow((frame, work, holds) => runInSavepoint(frame, () => afterCommit(work), holds))).toBe(rows);
    });

    it('holdInLevels', async () => {
      expect(
        await perRow((frame, work, holds) =>
          runTransaction(owner, 'conn', async (nested) => {
            holdInLevels(nested, holds);
            await afterCommit(work);
          }),
        ),
      ).toBe(rows);
    });

    it('addAfterCommitOf', async () => {
      expect(await perRow((frame, work, holds) => runInSavepoint(frame, async () => addAfterCommitOf(frame, work), holds))).toBe(
        rows,
      );
    });
  });
});
