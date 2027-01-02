import { describe, expect, it } from 'vitest';
import {
  afterCommit,
  afterRollback,
  afterTransactionEnds,
  errOfRollback,
  inTransaction,
  runInSavepoint,
  runTransaction,
  type TransactionFrame,
  type TransactionOutcome,
} from './transaction-context.ts';
import { showInstead } from './shown-errors.ts';

const owner = {};
const boomError = new Error('rolled back');

const inTransactionOn = <R>(body: (frame: TransactionFrame) => Promise<R>) => runTransaction(owner, 'conn', body);

/** Records each call of the end work with its outcome and whether it ran inside a transaction. */
function recorder() {
  const calls: { outcome: TransactionOutcome; inside: boolean }[] = [];

  return { calls, end: (outcome: TransactionOutcome) => void calls.push({ outcome, inside: inTransaction() }) };
}

const boom = (): never => {
  throw new Error('unreadable');
};

/** What nobody can read, as factories: the printers of the test runner would read a value handed to them. */
const UNREADABLE = [
  { what: 'an object without a prototype', make: () => Object.create(null) as unknown, said: 'an error' },
  {
    what: 'an error whose stack and message getters throw',
    make: () => Object.defineProperties(new Error(), { stack: { get: boom }, message: { get: boom } }) as unknown,
    said: 'Error',
  },
  {
    what: 'a revoked proxy',
    make: () => {
      const { proxy, revoke } = Proxy.revocable({}, {});

      revoke();

      return proxy as unknown;
    },
    said: 'an error',
  },
];

describe('afterTransactionEnds', () => {
  it("registered in a nested transaction() that rolls back, it does not run at that rollback; it runs once when the outermost transaction ends, with 'rolled back', also when that commits", async () => {
    const { calls, end } = recorder();
    let afterNested = -1;

    await inTransactionOn(async () => {
      await runTransaction(owner, 'conn', async () => {
        await afterTransactionEnds(end);
        throw boomError;
      }).catch(() => undefined);
      afterNested = calls.length;
    });

    expect(afterNested).toBe(0);
    expect(calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it("registered in a level of runInSavepoint that rejects, it runs once when the outermost transaction ends, with 'rolled back'", async () => {
    const { calls, end } = recorder();
    let afterLevel = -1;

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await afterTransactionEnds(end);
        throw boomError;
      }).catch(() => undefined);
      afterLevel = calls.length;
    });

    expect(afterLevel).toBe(0);
    expect(calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it("registered in the outermost transaction, it gets 'committed' after a commit and 'rolled back' after a rollback, once each", async () => {
    const committed = recorder();
    const rolledBack = recorder();

    await inTransactionOn(() => afterTransactionEnds(committed.end));
    await inTransactionOn(async () => {
      await afterTransactionEnds(rolledBack.end);
      throw boomError;
    }).catch(() => undefined);

    expect(committed.calls).toEqual([{ outcome: 'committed', inside: false }]);
    expect(rolledBack.calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it("registered in levels that all commit, it gets 'committed' after the outermost commit", async () => {
    const { calls, end } = recorder();
    let beforeEnd = -1;

    await inTransactionOn(async (frame) => {
      await runTransaction(owner, 'conn', () => runInSavepoint(frame, () => afterTransactionEnds(end)));
      beforeEnd = calls.length;
    });

    expect(beforeEnd).toBe(0);
    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it("runs at once with 'committed' outside a transaction", async () => {
    const { calls, end } = recorder();

    await afterTransactionEnds(end);

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it('throws a failure like after-commit work after a commit, and inside the SuppressedError after a rollback', async () => {
    const failure = new Error('cleanup failed');
    const fail = () => {
      throw failure;
    };

    await expect(inTransactionOn(() => afterTransactionEnds(fail))).rejects.toBe(failure);

    const rolledBack = await inTransactionOn(async () => {
      await afterTransactionEnds(fail);
      throw boomError;
    }).catch((error: unknown) => error);

    expect(rolledBack).toBeInstanceOf(SuppressedError);
    expect((rolledBack as SuppressedError).error).toBe(failure);
    expect((rolledBack as SuppressedError).suppressed).toBe(boomError);
  });

  it('hands work on from a rolled-back nested transaction whose parent finished to the nearest open transaction, and runs it once', async () => {
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let late!: Promise<void>;
    let beforeEnd = -1;

    await inTransactionOn(async () => {
      // The middle transaction finishes while the one inside it still runs.
      await runTransaction({}, 'middle', async () => {
        late = runTransaction({}, 'inner', async () => {
          await gate;
          await afterTransactionEnds(end);
          throw boomError;
        }).catch(() => undefined);
      });
      release();
      await late;
      beforeEnd = calls.length;
    });

    expect(beforeEnd).toBe(0);
    expect(calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it('sends work registered late from the call chain of an ended level to the level around it', async () => {
    const { calls, end } = recorder();
    let timer!: Promise<void>;
    let afterLevel = -1;

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        timer = new Promise<void>((resolve) => setImmediate(resolve)).then(() => afterTransactionEnds(end));
      });
      await timer;
      afterLevel = calls.length;
    });

    expect(afterLevel).toBe(0);
    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it('runs end work in registration order with after-commit work, and does not reorder it across a nested transaction', async () => {
    const seen: string[] = [];

    await inTransactionOn(async () => {
      await afterCommit(() => seen.push('a'));
      await runTransaction(owner, 'conn', () => afterTransactionEnds(() => seen.push('b')));
      await afterCommit(() => seen.push('c'));
      await afterRollback(() => seen.push('never'));
    });

    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('runs end work of a nested transaction that committed inside a level that rolled back as rolled back, when the outermost commits', async () => {
    const { calls, end } = recorder();

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await runTransaction(owner, 'conn', () => afterTransactionEnds(end));
        throw boomError;
      }).catch(() => undefined);
      expect(calls).toEqual([]);
    });

    expect(calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it('marks end work of a transaction started in a level and committed after that level rolled back as rolled back', async () => {
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let registeredIn!: () => void;
    const registered = new Promise<void>((resolve) => (registeredIn = resolve));
    let late!: Promise<unknown>;

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        late = runTransaction({}, 'other', async () => {
          await afterTransactionEnds(end);
          registeredIn();
          await gate;
        });
        await registered;
        throw boomError;
      }).catch(() => undefined);
      release();
      await late;
      expect(calls).toEqual([]);
    });

    expect(calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it('hands end work of a nested transaction that commits after the transaction around it finished to the nearest open one', async () => {
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let late!: Promise<unknown>;

    await inTransactionOn(async () => {
      await runTransaction({}, 'middle', async () => {
        late = runTransaction({}, 'inner', async () => {
          await gate;
          await afterTransactionEnds(end);
        });
      });
      release();
      await late;
      expect(calls, 'the outermost transaction is still open').toEqual([]);
    });

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it('keeps end work of a level that outlived its transaction for the nearest open one instead of refusing it', async () => {
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let level!: Promise<unknown>;

    await inTransactionOn(async (host) => {
      await runTransaction({}, 'inner', async () => {
        level = runInSavepoint(host, async () => {
          await afterTransactionEnds(end);
          await gate;
        });
      });
      release();
      await level;
      expect(calls).toEqual([]);
    });

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it('throws the failure of end work handed on as rolled back into a commit, and an AggregateError for several', async () => {
    const failures = [new Error('first'), new Error('second')];
    const failing = (count: number) =>
      inTransactionOn(async () => {
        await runTransaction(owner, 'conn', async () => {
          for (const failure of failures.slice(0, count))
            await afterTransactionEnds(() => {
              throw failure;
            });
          throw boomError;
        }).catch(() => undefined);
      }).catch((error: unknown) => error);

    expect(await failing(1)).toBe(failures[0]);
    const several = await failing(2);

    expect(several).toBeInstanceOf(AggregateError);
    expect((several as AggregateError).errors).toEqual(failures);
  });

  it('runs after-rollback work of a level at once and its end work, in order, when the outermost transaction ends', async () => {
    const seen: string[] = [];
    let afterLevel: string[] = [];

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await afterTransactionEnds(() => seen.push('end 1'));
        await afterRollback(() => seen.push('rollback'));
        await afterTransactionEnds(() => seen.push('end 2'));
        throw boomError;
      }).catch(() => undefined);
      afterLevel = [...seen];
    });

    expect(afterLevel).toEqual(['rollback']);
    expect(seen).toEqual(['rollback', 'end 1', 'end 2']);
  });

  it('goes on in the level a finished transaction began in when work comes from a transaction that ended later, and the level rolls back', async () => {
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let registeredIn!: () => void;
    const registered = new Promise<void>((resolve) => (registeredIn = resolve));
    let q!: Promise<unknown>;

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        await runTransaction({}, 'p', async () => {
          q = runTransaction({}, 'q', async () => {
            await afterTransactionEnds(end);
            registeredIn();
            await gate;
          });
          await registered;
        });
        release();
        await q;
        throw boomError;
      }).catch(() => undefined);
      expect(calls).toEqual([]);
    });

    expect(calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it('marks end work as rolled back when the transaction around its own rolled back before it committed', async () => {
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let registeredIn!: () => void;
    const registered = new Promise<void>((resolve) => (registeredIn = resolve));
    let inner!: Promise<unknown>;

    await inTransactionOn(async () => {
      await runTransaction({}, 'middle', async () => {
        inner = runTransaction({}, 'inner', async () => {
          await afterTransactionEnds(end);
          registeredIn();
          await gate;
        });
        await registered;
        throw boomError;
      }).catch(() => undefined);
      release();
      await inner;
      expect(calls).toEqual([]);
    });

    expect(calls).toEqual([{ outcome: 'rolled back', inside: false }]);
  });

  it('leaves end work a timer registers after its level rolled back as committed', async () => {
    const { calls, end } = recorder();
    let timer!: Promise<void>;

    await inTransactionOn(async (frame) => {
      await runInSavepoint(frame, async () => {
        timer = new Promise<void>((resolve) => setImmediate(resolve)).then(() => afterTransactionEnds(end));
        throw boomError;
      }).catch(() => undefined);
      await timer;
    });

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it('hands end work registered after the transaction of its call chain finished to the nearest open one', async () => {
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let late!: Promise<unknown>;

    await inTransactionOn(async () => {
      await runTransaction({}, 'inner', async () => {
        late = gate.then(() => afterTransactionEnds(end));
      });
      release();
      await late;
      expect(calls).toEqual([]);
    });

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it('runs end work registered after the last open transaction finished at once, outside a transaction', async () => {
    const { calls, end } = recorder();
    let late!: Promise<unknown>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    await inTransactionOn(async () => {
      late = gate.then(() => afterTransactionEnds(end));
    });
    release();
    await late;

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });

  it('runs end work of a level that resolves after the outermost transaction ended at once, and throws its failures like a commit', async () => {
    const failures = [new Error('first'), new Error('second')];
    const outlived = async (count: number) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let level!: Promise<unknown>;

      await inTransactionOn(async (host) => {
        level = runInSavepoint(host, async () => {
          for (const failure of failures.slice(0, count))
            await afterTransactionEnds(() => {
              throw failure;
            });
          await gate;
        });
      });
      release();

      return level.catch((error: unknown) => error);
    };
    const { calls, end } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let level!: Promise<unknown>;

    await inTransactionOn(async (host) => {
      level = runInSavepoint(host, async () => {
        await afterTransactionEnds(end);
        await gate;
      });
    });
    release();
    await level;

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
    expect(await outlived(1)).toBe(failures[0]);
    const several = await outlived(2);

    expect(several).toBeInstanceOf(AggregateError);
    expect((several as AggregateError).errors).toEqual(failures);
  });

  it('leaves end work a timer registers after a nested transaction() rolled back as committed, when the outer one commits', async () => {
    const { calls, end } = recorder();
    let timer!: Promise<void>;

    await inTransactionOn(async () => {
      await runTransaction(owner, 'conn', async () => {
        timer = new Promise<void>((resolve) => setImmediate(resolve)).then(() => afterTransactionEnds(end));
        throw boomError;
      }).catch(() => undefined);
      await timer;
    });

    expect(calls).toEqual([{ outcome: 'committed', inside: false }]);
  });
});

describe('failed after-rollback work with an error the framework shows another way', () => {
  it('quotes the shown one in the text of the SuppressedError, whose cause stays the failure', async () => {
    const failure = new Error('got payload-secret-77');

    showInstead(failure, new Error('left out'));
    const caught = await inTransactionOn(async () => {
      await afterRollback(() => {
        throw failure;
      });
      throw boomError;
    }).catch((error: unknown) => error as SuppressedError);

    expect(caught).toBeInstanceOf(SuppressedError);
    expect((caught as SuppressedError).message).toContain('left out');
    expect((caught as SuppressedError).message).not.toContain('payload-secret-77');
    expect((caught as SuppressedError).error).toBe(failure);
  });
});

describe('after-rollback work that fails with what cannot be read', () => {
  it.each(UNREADABLE)('still hands out a SuppressedError with the original error: $what', async ({ make, said }) => {
    const value = make();
    const caught = await inTransactionOn(async () => {
      await afterRollback(() => {
        throw value;
      });
      throw boomError;
    }).catch((error: unknown) => error as SuppressedError);

    expect(caught).toBeInstanceOf(SuppressedError);
    expect(caught.suppressed === boomError).toBe(true);
    expect(caught.error === value).toBe(true);
    expect(caught.message.endsWith(`is rolled back): ${said}`)).toBe(true);
  });

  it('reads no err of a rollback from a revoked proxy', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});

    revoke();
    expect(errOfRollback(proxy)).toBeUndefined();
  });

  it('rethrows a revoked proxy the callback threw', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});

    revoke();
    // A boolean and not the value: resolving a promise with a revoked proxy reads it.
    const same = await inTransactionOn(async () => {
      throw proxy;
    }).then(
      () => false,
      (error: unknown) => error === proxy,
    );

    expect(same).toBe(true);
    const caught = await inTransactionOn(async () => {
      await afterRollback(() => {
        throw new Error('cleanup failed');
      });
      throw proxy;
    }).catch((error: unknown) => error as SuppressedError);

    expect(caught).toBeInstanceOf(SuppressedError);
    expect(caught.suppressed === proxy).toBe(true);
  });
});
