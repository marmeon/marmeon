import { describe, expect, it } from 'vitest';
import {
  addAfterCommitOf,
  afterCommit,
  afterRollback,
  afterTransactionEnds,
  endLevelHold,
  holdInLevels,
  openLevelHold,
  runInSavepoint,
  runTransaction,
  type TransactionFrame,
  type TransactionOutcome,
} from './transaction-context.ts';

// Work of a transaction that ends late: it follows every transaction and level it was started in. Gates only, no timers.
const owner = {};
const other = {};
const third = {};
const boom = new Error('rolled back');

const on = <R>(who: object, body: (frame: TransactionFrame) => Promise<R>) => runTransaction(who, 'conn', body);
const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );
const gate = () => Promise.withResolvers<void>();

/** Registers one piece of work of each kind, all synchronously, each logged under `name`. */
function register(log: string[], name: string) {
  void afterCommit(() => void log.push(`${name}:commit`));
  void afterRollback(() => void log.push(`${name}:rollback`));
  void afterTransactionEnds((outcome) => void log.push(`${name}:end:${outcome}`));
}

const committed = (name: string) => [`${name}:commit`, `${name}:end:committed`];
const rolledBack = (name: string) => [`${name}:rollback`, `${name}:end:rolled back`];
const outcomes: TransactionOutcome[] = ['committed', 'rolled back'];

describe('a transaction on another connection that commits after the one around it ended', () => {
  it.each(['before', 'after'] as const)(
    'drops after-commit work and runs after-rollback work once when the transaction around it on another connection rolled back before it committed, registered %s that rollback',
    async (when) => {
      const log: string[] = [];
      const rolled = gate();
      let late!: Promise<void>;

      await settle(
        on(owner, async () => {
          late = on(other, async () => {
            if (when === 'before') register(log, 'late');
            await rolled.promise;
            if (when === 'after') register(log, 'late');
          });
          throw boom;
        }),
      );
      rolled.resolve();
      await late;

      expect(log).toEqual(rolledBack('late'));
    },
  );

  it('runs after-commit work once when the transaction around it committed first, and no after-rollback work', async () => {
    const log: string[] = [];
    const ended = gate();
    let late!: Promise<void>;

    await on(owner, async () => {
      late = on(other, async () => {
        register(log, 'late');
        await ended.promise;
      });
    });
    ended.resolve();
    await late;

    expect(log).toEqual(committed('late'));
  });

  it.each(outcomes)(
    'a nested transaction whose parent on another connection ended holds its work until the outermost ends: %s',
    async (outcome) => {
      const log: string[] = [];
      const ended = gate();
      let nested!: Promise<void>;

      await settle(
        on(owner, async () => {
          await on(other, async () => {
            nested = on(owner, async () => {
              await ended.promise;
              register(log, 'late');
            });
          });
          ended.resolve();
          await nested;
          log.push('outer ending');
          if (outcome === 'rolled back') throw boom;
        }),
      );

      expect(log).toEqual(['outer ending', ...(outcome === 'committed' ? committed('late') : rolledBack('late'))]);
    },
  );

  it.each(outcomes.flatMap((hold) => outcomes.map((outer) => [hold, outer] as const)))(
    'holds the work of such a nested transaction above a LevelHold until the outermost ends: hold %s, outermost %s',
    async (holdOutcome, outcome) => {
      const log: string[] = [];
      const hold = openLevelHold();
      const ended = gate();
      let nested!: Promise<void>;

      await settle(
        on(owner, async () => {
          await on(other, async () => {
            nested = on(owner, async (frame) => {
              holdInLevels(frame, [hold]);
              await ended.promise;
              register(log, 'late');
            });
          });
          ended.resolve();
          await nested;
          endLevelHold(hold, holdOutcome);
          log.push('outer ending');
          if (outcome === 'rolled back') throw boom;
        }),
      );
      const kept = holdOutcome === 'committed' && outcome === 'committed';

      expect(log).toEqual(['outer ending', ...(kept ? committed('late') : rolledBack('late'))]);
    },
  );

  it.each(['before', 'after'] as const)(
    'drops the work when the parent on another connection rolled back and the outermost commits, registered %s that rollback',
    async (when) => {
      const log: string[] = [];
      const rolled = gate();
      let nested!: Promise<void>;

      await on(owner, async () => {
        await settle(
          on(other, async () => {
            nested = on(owner, async () => {
              if (when === 'before') register(log, 'late');
              await rolled.promise;
              if (when === 'after') register(log, 'late');
            });
            throw boom;
          }),
        );
        rolled.resolve();
        await nested;
        log.push('outer ending');
      });

      expect(log).toEqual(['outer ending', ...rolledBack('late')]);
    },
  );

  it('follows a rolled-back transaction two levels out although its direct parent began to nest it after that rollback', async () => {
    const log: string[] = [];
    const rolled = gate();
    const parentEnded = gate();
    let late!: Promise<void>;
    let inner!: Promise<void>;

    await settle(
      on(owner, async () => {
        late = on(other, async () => {
          await rolled.promise;
          inner = on(third, async () => {
            await parentEnded.promise;
            register(log, 'late');
          });
        });
        throw boom;
      }),
    );
    rolled.resolve();
    await late;
    parentEnded.resolve();
    await inner;

    expect(log).toEqual(rolledBack('late'));
  });

  it('drops the work of a transaction begun in a savepoint level that rolled back while the transaction around the level stays open', async () => {
    const log: string[] = [];
    const rolled = gate();
    let late!: Promise<void>;

    await on(owner, async (frame) => {
      await settle(
        runInSavepoint(frame, async () => {
          late = on(other, async () => {
            await rolled.promise;
            register(log, 'late');
          });
          throw boom;
        }),
      );
      rolled.resolve();
      await late;
      log.push('outer ending');
    });

    expect(log).toEqual(['outer ending', ...rolledBack('late')]);
  });

  it('a late transaction that itself rolls back runs its after-rollback work once and drops the rest', async () => {
    const log: string[] = [];
    const ended = gate();
    let late!: Promise<void>;

    await on(owner, async () => {
      late = on(other, async () => {
        await ended.promise;
        register(log, 'late');
        throw boom;
      });
      late.catch(() => undefined);
    });
    ended.resolve();

    expect(await settle(late)).toBe(boom);
    expect(log).toEqual(rolledBack('late'));
  });

  it('keeps registration order between work of the outermost and of a late nested transaction', async () => {
    const log: string[] = [];
    const ended = gate();
    let nested!: Promise<void>;

    await on(owner, async () => {
      register(log, 'x');
      await on(other, async () => {
        nested = on(owner, async () => {
          register(log, 'y');
          await ended.promise;
        });
      });
      register(log, 'z');
      ended.resolve();
      await nested;
    });

    expect(log).toEqual([...committed('x'), ...committed('y'), ...committed('z')]);
  });

  it('throws a failure of the after-rollback work from the late transaction() when nothing is open', async () => {
    const log: string[] = [];
    const rolled = gate();
    const failure = new Error('cleanup failed');
    let late!: Promise<void>;

    await settle(
      on(owner, async () => {
        late = on(other, async () => {
          await rolled.promise;
          register(log, 'late');
          await afterRollback(() => {
            throw failure;
          });
        });
        late.catch(() => undefined);
        throw boom;
      }),
    );
    rolled.resolve();

    expect(await settle(late)).toBe(failure);
    expect(log).toEqual(rolledBack('late'));
  });

  it('throws a failure of the after-rollback work from the outermost transaction when that is open', async () => {
    const log: string[] = [];
    const rolled = gate();
    const failure = new Error('cleanup failed');
    let nested!: Promise<void>;

    const outer = on(owner, async () => {
      await settle(
        on(other, async () => {
          nested = on(owner, async () => {
            await rolled.promise;
            register(log, 'late');
            await afterRollback(() => {
              throw failure;
            });
          });
          throw boom;
        }),
      );
      rolled.resolve();
      await nested;
      log.push('outer ending');
    });

    expect(await settle(outer)).toBe(failure);
    expect(log).toEqual(['outer ending', ...rolledBack('late')]);
  });

  it('work handed over while the end of the transaction around it is still running follows that end', async () => {
    const log: string[] = [];
    const release = gate();
    let late!: Promise<void>;

    await settle(
      on(owner, async () => {
        late = on(other, async () => {
          register(log, 'late');
          await release.promise;
        });
        // The outer transaction() is still busy with its own end while this one commits.
        await afterRollback(async () => {
          release.resolve();
          await late;
          log.push('outer cleanup done');
        });
        throw boom;
      }),
    );

    expect(log).toEqual([...rolledBack('late'), 'outer cleanup done']);
  });

  it('drops the work of a transaction called in a savepoint level that rolled back while it waited for its turn', async () => {
    const log: string[] = [];
    const turn = gate();
    let late!: Promise<void>;

    await on(owner, async (frame) => {
      await settle(
        runInSavepoint(frame, async () => {
          late = runTransaction(
            other,
            'conn',
            async () => register(log, 'late'),
            async (run) => {
              await turn.promise;

              return run();
            },
          );
          throw boom;
        }),
      );
      turn.resolve();
      await late;
    });

    expect(log).toEqual(rolledBack('late'));
  });

  it('runs after-commit work of a transaction begun after the savepoint level rolled back by code that outlived it', async () => {
    const log: string[] = [];
    const rolled = gate();
    let late!: Promise<void>;

    await on(owner, async (frame) => {
      await settle(
        runInSavepoint(frame, async () => {
          late = rolled.promise.then(() => on(other, async () => void (await afterCommit(() => void log.push('commit')))));
          throw boom;
        }),
      );
      // Nothing is registered between the rollback and the late begin: the two must still not tie.
      rolled.resolve();
      await late;
    });

    expect(log).toEqual(['commit']);
  });

  it('drops work for a host that ended when it goes on through a rolled-back transaction on another connection', async () => {
    const log: string[] = [];
    const hostEnded = gate();
    let late!: Promise<void>;

    await on(owner, async (outermost) => {
      await settle(
        on(other, async () => {
          await runInSavepoint(outermost, async () => {
            await on(third, async (host) => {
              late = runInSavepoint(host, async () => {
                addAfterCommitOf(host, () => void log.push('for host'));
                await hostEnded.promise;
              });
            });
          });
          throw boom;
        }),
      );
      hostEnded.resolve();
      await late;
      log.push('outer ending');
    });

    expect(log).toEqual(['outer ending']);
  });

  it('names no after-commit work when several pieces of after-rollback work of a late transaction fail', async () => {
    const rolled = gate();
    const failures = [new Error('first cleanup'), new Error('second cleanup')];
    let late!: Promise<void>;

    await settle(
      on(owner, async () => {
        late = on(other, async () => {
          await rolled.promise;
          for (const failure of failures)
            await afterRollback(() => {
              throw failure;
            });
        });
        late.catch(() => undefined);
        throw boom;
      }),
    );
    rolled.resolve();
    const error = await settle(late);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual(failures);
    expect((error as AggregateError).message).toBe(
      '2 pieces of work failed (the transaction is committed; work of a transaction or savepoint that rolled back is among them).',
    );
  });

  it('names after-commit work when several pieces of it fail', async () => {
    const failures = [new Error('first mail'), new Error('second mail')];
    const error = await settle(
      on(owner, async () => {
        for (const failure of failures)
          await afterCommit(() => {
            throw failure;
          });
      }),
    );

    expect((error as AggregateError).errors).toEqual(failures);
    expect((error as AggregateError).message).toBe('2 pieces of after-commit work failed (the transaction is committed).');
  });
});
