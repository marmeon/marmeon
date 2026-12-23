import { afterCommit, afterRollback, err, outsideTransaction, TransactionError, TransactionFinishedError } from '@marmeon/core';
import { addAfterCommitOf } from '@marmeon/core/internal';
import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import type { Connections } from './connections.ts';
import {
  BESIDE_DB_TRANSACTION,
  BESIDE_STATEMENT,
  BESIDE_TRANSACTION,
  BESIDE_UNIT,
  OPEN_UNIT,
  SAVEPOINT_BESIDE,
} from './driver.ts';
import { Repository, type Transaction } from './index.ts';
import { withinTransactionLevel } from './transaction-level.ts';

// The cases on MySQL run in pnpm test:mysql, which sets MARMEON_TEST_MYSQL_URL.

type Trx = Transaction<any>;

class Notes extends Repository<'level_notes', { level_notes: { id: number; label: string } }> {
  static table = 'level_notes' as const;
}
type Kind = 'connections.transaction()' | 'db.transaction()' | 'db.startTransaction()' | 'nested connections.transaction()';

const kinds: readonly Kind[] = [
  'connections.transaction()',
  'db.transaction()',
  'db.startTransaction()',
  'nested connections.transaction()',
];
/** The row the outer transaction of a nested one inserts before it starts the nested one. */
const OUTER_ROW = 100;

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

const insert = (trx: Trx, id: number) => sql`insert into level_notes (id, label) values (${id}, ${'row ' + id})`.execute(trx);

afterEach(() => vi.restoreAllMocks());

describe.each(drivers)('work in a level of the driver, on a transaction handle of %s', (driver) => {
  /** The warnings of the process: none may say that a transaction was left open. */
  const warned = () => vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  const leftOpen = (spy: ReturnType<typeof warned>) =>
    spy.mock.calls.filter((call) => JSON.stringify(call).includes('MARMEON_TRANSACTION_LEFT_OPEN'));

  async function withTable<R>(run: (connections: Connections) => Promise<R>): Promise<R> {
    const { connections, close } = await freshConnections(driver, { managed: false });

    try {
      await sql`create table level_notes (id integer primary key, label text not null)`.execute(connections.get());

      return await run(connections);
    } finally {
      await close();
    }
  }

  const rows = async (connections: Connections): Promise<number[]> =>
    (await sql<{ id: number }>`select id from level_notes order by id`.execute(connections.get())).rows.map((row) =>
      Number(row.id),
    );

  /**
   * Runs `body` in a transaction of this kind and returns what the transaction threw (for the nested kind: what the nested one threw, with the
   * outer one committing its own row). `body` is handed a handle that is the transaction itself.
   */
  async function attempt(connections: Connections, kind: Kind, body: (trx: Trx) => Promise<void>): Promise<unknown> {
    const db = connections.get<any>();

    switch (kind) {
      case 'connections.transaction()':
        return settle(connections.transaction((trx) => body(trx as Trx)));
      case 'db.transaction()':
        return settle(db.transaction().execute(body));
      case 'db.startTransaction()': {
        const trx = await db.startTransaction().execute();

        try {
          await body(trx);
        } catch (error) {
          await trx.rollback().execute();

          return error;
        }

        try {
          await trx.commit().execute();
        } catch (error) {
          await trx.rollback().execute();

          return error;
        }

        return undefined;
      }

      case 'nested connections.transaction()': {
        let inner: unknown;

        await connections.transaction(async (outer) => {
          await insert(outer as Trx, OUTER_ROW);
          inner = await settle(connections.transaction((trx) => body(trx as Trx)));
        });

        return inner;
      }
    }
  }

  /** The rows a transaction of the kind leaves behind: the outer row of the nested kind, and `ids`. */
  const base = (kind: Kind, ...ids: number[]): number[] =>
    [...(kind === 'nested connections.transaction()' ? [OUTER_ROW] : []), ...ids].sort((a, b) => a - b);

  /** The connection is usable afterwards: another transaction commits a row and finds it. */
  async function followedBy(connections: Connections): Promise<void> {
    await connections.transaction(async (trx) => {
      await insert(trx as Trx, 900);
    });
    expect(await rows(connections)).toContain(900);
  }

  it.each(kinds)('commits the rows of the work with the transaction and never takes the otherwise path (%s)', async (kind) => {
    await withTable(async (connections) => {
      const emitted = warned();
      const otherwise = vi.fn(async () => 'other');
      const outcome = await attempt(connections, kind, async (trx) => {
        await insert(trx, 1);
        await expect(withinTransactionLevel(trx, async () => (await insert(trx, 2), 'work'), otherwise)).resolves.toBe('work');
      });

      expect(outcome).toBeUndefined();
      expect(otherwise).not.toHaveBeenCalled();
      expect(await rows(connections)).toEqual(base(kind, 1, 2));
      expect(leftOpen(emitted)).toEqual([]);
      await followedBy(connections);
    });
  });

  it.each(kinds)('a work that throws takes back only its own rows (%s)', async (kind) => {
    await withTable(async (connections) => {
      const emitted = warned();
      const failure = new Error('work failed');
      const outcome = await attempt(connections, kind, async (trx) => {
        await insert(trx, 1);
        await expect(
          withinTransactionLevel(
            trx,
            async () => {
              await insert(trx, 2);
              throw failure;
            },
            async () => undefined,
          ),
        ).rejects.toBe(failure);
      });

      expect(outcome).toBeUndefined();
      expect(await rows(connections)).toEqual(base(kind, 1));
      expect(leftOpen(emitted)).toEqual([]);
      await followedBy(connections);
    });
  });

  it.each(kinds)(
    'a transaction whose callback returns while the work is still running rolls back and throws D24; nothing of the work is kept (%s)',
    async (kind) => {
      await withTable(async (connections) => {
        const emitted = warned();
        const held = gate();
        const inserted = gate();
        let unit!: Promise<unknown>;
        let later!: Promise<unknown>;
        const outcome = await attempt(connections, kind, async (trx) => {
          await insert(trx, 1);
          const work = withinTransactionLevel(
            trx,
            async () => {
              await insert(trx, 2);
              inserted.open();
              await held.promise;
              later = settle(insert(trx, 3));
              await later;
              await insert(trx, 4);
            },
            async () => undefined,
          );

          unit = settle(work);
          await inserted.promise;
          try {
            await Promise.all([work, Promise.reject(new Error('refused'))]);
          } catch {
            // The batch failed early and the callback goes on: the work is still running.
          }
        });

        expect(outcome).toBeInstanceOf(TransactionError);
        expect((outcome as Error).message).toContain(OPEN_UNIT);
        held.open();
        const ended = await unit;

        // The trx of a connections.transaction() says that its transaction is over; Kysely's own state refuses what goes through another handle.
        for (const refused of [ended, await later]) {
          if (kind.includes('connections.transaction()')) {
            expect(refused).toBeInstanceOf(TransactionFinishedError);
            expect((refused as Error).message).toContain('was rolled back');
          } else expect((refused as Error).message).toMatch(/already rolled back/);
        }

        expect(await rows(connections)).toEqual(base(kind));
        expect(leftOpen(emitted)).toEqual([]);
        await followedBy(connections);
      });
    },
  );

  type Beside = readonly [string, (connections: Connections, body: (inner: Trx) => Promise<void>) => Promise<unknown>];
  const siblings: readonly Beside[] = [
    ['a nested connections.transaction()', (connections, body) => connections.transaction((inner) => body(inner as Trx))],
    ['a db.transaction() inside connections.transaction()', (connections, body) => connections.get().transaction().execute(body)],
  ];

  it.each(siblings)(
    'a nested transaction started beside a running work, outside it, is refused before it sends anything; the work keeps all its rows (%s)',
    async (_name, nested) => {
      await withTable(async (connections) => {
        const reached = gate();
        const go = gate();
        let ran = false;
        let sibling: unknown;
        let result: unknown;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            const work = withinTransactionLevel(
              trx as Trx,
              async () => {
                await insert(trx as Trx, 1);
                reached.open();
                await go.promise;
                await insert(trx as Trx, 2);
                await insert(trx as Trx, 3);

                return 'done';
              },
              async () => 'other',
            );

            await reached.promise;
            sibling = await settle(
              nested(connections, async (inner) => {
                ran = true;
                await insert(inner, 100);
              }),
            );
            go.open();
            result = await work;
          }),
        );

        expect(outcome).toBeUndefined();
        expect(sibling).toBeInstanceOf(TransactionError);
        expect((sibling as Error).message).toContain(BESIDE_UNIT);
        expect(ran).toBe(false);
        expect(result).toBe('done');
        expect(await rows(connections)).toEqual([1, 2, 3]);
        await followedBy(connections);
      });
    },
  );

  it('a nested transaction started inside the work belongs to it: it commits with the work', async () => {
    await withTable(async (connections) => {
      const outcome = await settle(
        connections.transaction(async (trx) => {
          await withinTransactionLevel(
            trx as Trx,
            async () => {
              await insert(trx as Trx, 1);
              await connections.transaction(async (inner) => void (await insert(inner as Trx, 2)));
              await connections
                .get()
                .transaction()
                .execute(async (inner) => void (await insert(inner, 3)));
            },
            async () => undefined,
          );
        }),
      );

      expect(outcome).toBeUndefined();
      expect(await rows(connections)).toEqual([1, 2, 3]);
      await followedBy(connections);
    });
  });

  it('a work started beside a running nested transaction, outside it, is refused before it sends anything', async () => {
    await withTable(async (connections) => {
      const nestedIn = gate();
      const refused = gate();
      let ran = false;
      let work: unknown;
      let nested: unknown;
      const outcome = await settle(
        connections.transaction(async (trx) => {
          const running = settle(
            connections.transaction(async (inner) => {
              await insert(inner as Trx, 100);
              nestedIn.open();
              await refused.promise;
              throw new Error('nested fails');
            }),
          );

          await nestedIn.promise;
          work = await settle(
            withinTransactionLevel(
              trx as Trx,
              async () => {
                ran = true;
                await insert(trx as Trx, 1);
              },
              async () => undefined,
            ),
          );
          refused.open();
          nested = await running;
        }),
      );

      expect(outcome).toBeUndefined();
      expect(work).toBeInstanceOf(TransactionError);
      expect((work as Error).message).toContain(BESIDE_TRANSACTION);
      expect(ran).toBe(false);
      expect((nested as Error).message).toBe('nested fails');
      expect(await rows(connections)).toEqual([]);
      await followedBy(connections);
    });
  });

  it('a work started beside a running db.transaction(), outside it, is refused before it sends anything; one started inside its callback runs and commits', async () => {
    await withTable(async (connections) => {
      const xWrote = gate();
      const xGo = gate();
      let ran = false;
      let beside: unknown;
      let x: unknown;
      const statements: string[] = [];
      const stop = connections.onQuery((query) => {
        if (query.sql.startsWith('savepoint')) statements.push(query.sql);
      });
      const outcome = await settle(
        connections.transaction(async (trx) => {
          const running = settle(
            connections
              .get()
              .transaction()
              .execute(async (xTrx) => {
                await insert(xTrx, 100);
                xWrote.open();
                await xGo.promise;
                await withinTransactionLevel(
                  trx as Trx,
                  async () => {
                    await insert(trx as Trx, 2);
                  },
                  async () => undefined,
                );
              }),
          );

          await xWrote.promise;
          const before = statements.length;

          beside = await settle(
            withinTransactionLevel(
              trx as Trx,
              async () => {
                ran = true;
                await insert(trx as Trx, 1);
              },
              async () => undefined,
            ),
          );
          expect(statements.length).toBe(before);
          xGo.open();
          x = await running;
        }),
      );

      stop();
      expect(outcome).toBeUndefined();
      expect(beside).toBeInstanceOf(TransactionError);
      expect((beside as Error).message).toContain(BESIDE_DB_TRANSACTION);
      expect(ran).toBe(false);
      expect(x).toBeUndefined();
      expect(await rows(connections)).toEqual([2, 100]);
      await followedBy(connections);
    });
  });

  it('a work through the trx of a running db.startTransaction() runs, and tryInsert() of a repository bound with using(trx) runs while it is open', async () => {
    await withTable(async (connections) => {
      const notes = new Notes(connections as never);
      const outcome = await settle(
        connections.transaction(async () => {
          const started = await connections.get<any>().startTransaction().execute();

          await withinTransactionLevel(
            started,
            async () => {
              await insert(started, 1);
            },
            async () => undefined,
          );
          await notes.using(started as Trx).tryInsert({ id: 2, label: 'bound' } as never);
          await started.commit().execute();
        }),
      );

      expect(outcome).toBeUndefined();
      expect(await rows(connections)).toEqual([1, 2]);
      await followedBy(connections);
    });
  });

  it('a work started inside a nested transaction through the outer trx belongs to it: it commits with the nested one', async () => {
    await withTable(async (connections) => {
      const outcome = await settle(
        connections.transaction(async (trx) => {
          await connections.transaction(async (inner) => {
            await insert(inner as Trx, 100);
            await withinTransactionLevel(
              trx as Trx,
              async () => void (await insert(trx as Trx, 1)),
              async () => undefined,
            );
          });
        }),
      );

      expect(outcome).toBeUndefined();
      expect(await rows(connections)).toEqual([1, 100]);
      await followedBy(connections);
    });
  });

  it.each([
    ['db.transaction()', false],
    ['connections.transaction() under isolate()', true],
  ] as const)(
    'a statement from a timer the work started runs after the transaction ended, also in a new transaction on the same connection (%s)',
    async (_name, isolated) => {
      await withTable(async (connections) => {
        const isolation = isolated ? await connections.isolate() : undefined;
        const held = gate();
        const inserted = gate();
        const later = gate();
        let unit!: Promise<unknown>;
        let task!: Promise<unknown>;
        const begin = (work: (trx: Trx) => Promise<void>) =>
          isolated ? connections.transaction((trx) => work(trx as Trx)) : connections.get().transaction().execute(work);

        try {
          const outcome = await settle(
            begin(async (trx) => {
              unit = settle(
                withinTransactionLevel(
                  trx,
                  async () => {
                    await insert(trx, 1);
                    // Something the work starts and does not own: a timer, a lazily started background loop.
                    task = new Promise((resolve) => setTimeout(resolve, 0))
                      .then(() => later.promise)
                      .then(() =>
                        outsideTransaction(async () => {
                          await sql`select 1`.execute(connections.get());
                          await connections.transaction(async (fresh) => void (await insert(fresh as Trx, 7)));

                          return 'fresh statements ran';
                        }),
                      )
                      .catch((error: unknown) => error);
                    inserted.open();
                    await held.promise;
                  },
                  async () => undefined,
                ),
              );
              await inserted.promise;
            }),
          );

          expect(outcome).toBeInstanceOf(TransactionError);
          expect((outcome as Error).message).toContain(OPEN_UNIT);
          held.open();
          await unit;
          // The transaction is over and the connection is free: a fresh transaction on it, then the timer.
          await connections.transaction(async (fresh) => void (await insert(fresh as Trx, 5)));
          later.open();
          expect(await task).toBe('fresh statements ran');
          expect(await rows(connections)).toContain(7);
        } finally {
          held.open();
          if (isolation) await expect(isolation.rollback()).resolves.toEqual({ ended: false });
        }
      });
    },
  );

  it('a repository call that opens its own savepoint, started beside a running work, is refused: tryInsert() of a repository that joins the transaction', async () => {
    await withTable(async (connections) => {
      const notes = new Notes(connections as never);
      const reached = gate();
      const go = gate();
      let beside: unknown;
      const outcome = await settle(
        connections.transaction(async (trx) => {
          const work = withinTransactionLevel(
            trx as Trx,
            async () => {
              await insert(trx as Trx, 1);
              reached.open();
              await go.promise;
              await insert(trx as Trx, 3);
            },
            async () => undefined,
          );

          await reached.promise;
          beside = await settle(notes.tryInsert({ id: 2, label: 'beside' } as never));
          go.open();
          await work;
        }),
      );

      expect(outcome).toBeUndefined();
      expect(beside).toBeInstanceOf(TransactionError);
      expect((beside as Error).message).toContain(BESIDE_UNIT);
      expect(await rows(connections)).toEqual([1, 3]);
    });
  });

  it('a plain statement sent beside a running work, outside it, is refused and not sent, so the work that then fails takes no reported write with it', async () => {
    await withTable(async (connections) => {
      const reached = gate();
      const go = gate();
      let beside: unknown;
      let work: unknown;
      const outcome = await settle(
        connections.transaction(async (trx) => {
          await insert(trx as Trx, OUTER_ROW);
          const running = settle(
            withinTransactionLevel(
              trx as Trx,
              async () => {
                await insert(trx as Trx, 1);
                reached.open();
                await go.promise;
                throw new Error('work failed');
              },
              async () => undefined,
            ),
          );

          await reached.promise;
          beside = await settle(insert(trx as Trx, 2));
          go.open();
          work = await running;
        }),
      );

      expect(outcome).toBeUndefined();
      expect((work as Error).message).toBe('work failed');
      expect(beside).toBeInstanceOf(TransactionError);
      expect((beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(await rows(connections)).toEqual([OUTER_ROW]);
    });
  });

  it.each(['db.transaction()', 'db.startTransaction()'] as const)(
    'a plain statement through the handle of %s beside a running transaction() of a bound repository is refused, so the rollback of that transaction takes no reported write',
    async (kind) => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const reached = gate();
        const go = gate();
        let beside: unknown;
        const outcome = await attempt(connections, kind, async (trx) => {
          await insert(trx, OUTER_ROW);
          const running = settle(
            notes.using(trx).transaction(async () => {
              await insert(trx, 1);
              reached.open();
              await go.promise;
              throw new Error('work failed');
            }),
          );

          await reached.promise;
          beside = await settle(insert(trx, 2));
          go.open();
          await running;
        });

        expect(outcome).toBeUndefined();
        expect(beside).toBeInstanceOf(TransactionError);
        expect((beside as Error).message).toContain(BESIDE_STATEMENT);
        expect(await rows(connections)).toEqual([OUTER_ROW]);
      });
    },
  );

  it('a plain statement through the handle of db.transaction() beside a running work is refused, and a statement of the work itself is not', async () => {
    await withTable(async (connections) => {
      const reached = gate();
      const go = gate();
      let beside: unknown;
      const outcome = await attempt(connections, 'db.transaction()', async (trx) => {
        await insert(trx, OUTER_ROW);
        const running = withinTransactionLevel(
          trx,
          async () => {
            await insert(trx, 1);
            reached.open();
            await go.promise;
            await insert(trx, 3);
          },
          async () => undefined,
        );

        await reached.promise;
        beside = await settle(insert(trx, 2));
        go.open();
        await running;
      });

      expect(outcome).toBeUndefined();
      expect(beside).toBeInstanceOf(TransactionError);
      expect((beside as Error).message).toContain(BESIDE_STATEMENT);
      expect(await rows(connections)).toEqual([1, 3, OUTER_ROW]);
    });
  });

  it("a statement inside the bound repository's own transaction() callback is not refused, and it goes with that transaction's rollback", async () => {
    await withTable(async (connections) => {
      const notes = new Notes(connections as never);
      let inside: unknown = 'not run';
      const outcome = await settle(
        connections.transaction(async (trx) => {
          await insert(trx as Trx, OUTER_ROW);
          await settle(
            notes.using(trx as Trx).transaction(async () => {
              inside = await settle(insert(trx as Trx, 1));
              throw new Error('rolled back');
            }),
          );
        }),
      );

      expect(outcome).toBeUndefined();
      expect(inside).toBeUndefined();
      expect(await rows(connections)).toEqual([OUTER_ROW]);
    });
  });

  type Handle = 'connections.transaction()' | 'db.startTransaction()';
  const handles: readonly Handle[] = ['connections.transaction()', 'db.startTransaction()'];

  /** Runs `body` in a transaction of this kind, handed the transaction itself, and returns what the transaction threw. */
  const inTransaction = (connections: Connections, handle: Handle, body: (trx: Trx) => Promise<void>) =>
    attempt(connections, handle, body);

  it.each(handles)(
    'transaction() of a repository bound with using(trx) that rolls back beside a running work is refused, and cannot take the rows of the work with it (%s)',
    async (handle) => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const reached = gate();
        const go = gate();
        const second = gate();
        const besideIn = gate();
        const besideGo = gate();
        const finish = gate();
        let ran = false;
        let beside: unknown;
        let result: unknown;
        const outcome = await inTransaction(connections, handle, async (trx) => {
          const work = withinTransactionLevel(
            trx,
            async () => {
              await insert(trx, 1);
              reached.open();
              await go.promise;
              await insert(trx, 2);
              second.open();
              await finish.promise;
              await insert(trx, 3);

              return 'done';
            },
            async () => 'other',
          );

          await reached.promise;
          const besideRun = settle(
            notes.using(trx).transaction(async () => {
              ran = true;
              besideIn.open();
              await besideGo.promise;
              throw new Error('beside fails');
            }),
          );

          // Main: the repository's savepoint is set above the work's, and takes the work's next row into it. Now: refused at once.
          await Promise.race([besideIn.promise, besideRun]);
          go.open();
          await second.promise;
          besideGo.open();
          beside = await besideRun;
          finish.open();
          result = await work;
        });

        expect(outcome).toBeUndefined();
        expect(beside).toBeInstanceOf(TransactionError);
        expect((beside as Error).message).toContain(BESIDE_UNIT);
        expect(ran).toBe(false);
        expect(result).toBe('done');
        expect(await rows(connections)).toEqual([1, 2, 3]);
        await followedBy(connections);
      });
    },
  );

  it.each(handles)(
    'tryInsert() of a repository bound with using(trx), started beside a running work, is refused (%s)',
    async (handle) => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const reached = gate();
        const go = gate();
        let beside: unknown;
        const outcome = await inTransaction(connections, handle, async (trx) => {
          const work = withinTransactionLevel(
            trx,
            async () => {
              await insert(trx, 1);
              reached.open();
              await go.promise;
              await insert(trx, 3);
            },
            async () => undefined,
          );

          await reached.promise;
          beside = await settle(notes.using(trx).tryInsert({ id: 2, label: 'beside' } as never));
          go.open();
          await work;
        });

        expect(outcome).toBeUndefined();
        expect(beside).toBeInstanceOf(TransactionError);
        expect((beside as Error).message).toContain(BESIDE_UNIT);
        expect(await rows(connections)).toEqual([1, 3]);
      });
    },
  );

  it('two transaction() calls of a repository bound with using(trx) in a Promise.all: the second is refused, the first keeps its rows', async () => {
    await withTable(async (connections) => {
      const notes = new Notes(connections as never);
      const firstIn = gate();
      const go = gate();
      let outcomes: unknown[] = [];
      const outcome = await settle(
        connections.transaction(async (trx) => {
          const bound = notes.using(trx as Trx);
          const first = settle(
            bound.transaction(async () => {
              await insert(trx as Trx, 1);
              firstIn.open();
              await go.promise;
              await insert(trx as Trx, 2);
            }),
          );

          await firstIn.promise;
          const second = settle(bound.transaction(async () => void (await insert(trx as Trx, 3))));

          outcomes = [await second];
          go.open();
          outcomes.push(await first);
        }),
      );

      expect(outcome).toBeUndefined();
      expect((outcomes[0] as Error).message).toContain(BESIDE_UNIT);
      expect(outcomes[1]).toBeUndefined();
      expect(await rows(connections)).toEqual([1, 2]);
    });
  });

  it('transaction() of a repository bound with using(trx), started beside a running nested transaction outside it, is refused', async () => {
    await withTable(async (connections) => {
      const notes = new Notes(connections as never);
      const nestedIn = gate();
      const refused = gate();
      let ran = false;
      let beside: unknown;
      let nested: unknown;
      const outcome = await settle(
        connections.transaction(async (trx) => {
          const running = settle(
            connections.transaction(async (inner) => {
              await insert(inner as Trx, 100);
              nestedIn.open();
              await refused.promise;
              throw new Error('nested fails');
            }),
          );

          await nestedIn.promise;
          beside = await settle(
            notes.using(trx as Trx).transaction(async () => {
              ran = true;
              await insert(trx as Trx, 1);
            }),
          );
          refused.open();
          nested = await running;
        }),
      );

      expect(outcome).toBeUndefined();
      expect((beside as Error).message).toContain(BESIDE_TRANSACTION);
      expect(ran).toBe(false);
      expect((nested as Error).message).toBe('nested fails');
      expect(await rows(connections)).toEqual([]);
    });
  });

  it.each(handles)(
    'a repository bound with using(trx) inside the work belongs to it: a taken value is an err, its savepoint goes, and the work commits (%s)',
    async (handle) => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        let taken: unknown;
        const outcome = await inTransaction(connections, handle, async (trx) => {
          await withinTransactionLevel(
            trx,
            async () => {
              await insert(trx, 1);
              taken = await notes.using(trx).tryInsert({ id: 1, label: 'again' } as never);
              await notes.using(trx).transaction(async (bound) => {
                await bound.insert({ id: 2, label: 'inside' } as never);
                await bound.transaction(async () => void (await insert(trx, 3)));
              });
            },
            async () => undefined,
          );
          await notes.using(trx).insert({ id: 4, label: 'after' } as never);
        });

        expect(outcome).toBeUndefined();
        expect(taken).toMatchObject({ ok: false, error: { kind: 'duplicate' } });
        expect(await rows(connections)).toEqual([1, 2, 3, 4]);
        await followedBy(connections);
      });
    },
  );

  it('a commit of the transaction while transaction() of a repository bound with using(trx) runs is refused: neither commits a part of it', async () => {
    await withTable(async (connections) => {
      const notes = new Notes(connections as never);
      const db = connections.get();
      const trx = await db.startTransaction().execute();
      const inside = gate();
      const go = gate();
      const write = settle(
        notes.using(trx as Trx).transaction(async () => {
          await insert(trx as Trx, 1);
          inside.open();
          await go.promise;
          await insert(trx as Trx, 2);
        }),
      );

      await inside.promise;
      const commit = await settle(trx.commit().execute());

      go.open();
      const written = await write;

      await settle(trx.rollback().execute());
      expect(commit).toBeInstanceOf(TransactionError);
      expect(written).toBeInstanceOf(Error);
      expect(await rows(connections)).toEqual([]);
      await followedBy(connections);
    });
  });

  it.each(['savepoint', 'rollbackToSavepoint', 'releaseSavepoint'] as const)(
    "Kysely's %s() on a transaction of db.startTransaction(), beside a running work, is refused before it sends anything; the work keeps all its rows",
    async (method) => {
      await withTable(async (connections) => {
        const db = connections.get();
        const trx = await db.startTransaction().execute();
        const reached = gate();
        const go = gate();
        let beside: unknown;

        try {
          const marked = await trx.savepoint('mark').execute();
          const work = withinTransactionLevel(
            trx as Trx,
            async () => {
              await insert(trx as Trx, 1);
              reached.open();
              await go.promise;
              await insert(trx as Trx, 2);
            },
            async () => undefined,
          );

          await reached.promise;
          beside = await settle(
            method === 'savepoint'
              ? marked.savepoint('beside').execute()
              : method === 'rollbackToSavepoint'
                ? marked.rollbackToSavepoint('mark').execute()
                : marked.releaseSavepoint('mark').execute(),
          );
          go.open();
          await work;
          await marked.releaseSavepoint('mark').execute();
          await trx.commit().execute();
        } catch (error) {
          await trx.rollback().execute();
          throw error;
        }

        expect(beside).toBeInstanceOf(TransactionError);
        expect((beside as Error).message).toContain(SAVEPOINT_BESIDE);
        expect(await rows(connections)).toEqual([1, 2]);
        await followedBy(connections);
      });
    },
  );

  it("Kysely's savepoints set inside the work belong to it: set, rolled back to and released there, the work commits", async () => {
    await withTable(async (connections) => {
      const db = connections.get();
      const trx = await db.startTransaction().execute();

      try {
        await withinTransactionLevel(
          trx as Trx,
          async () => {
            await insert(trx as Trx, 1);
            const marked = await trx.savepoint('inside').execute();

            await insert(trx as Trx, 2);
            await marked.rollbackToSavepoint('inside').execute();
            await marked.releaseSavepoint('inside').execute();
            await insert(trx as Trx, 3);
          },
          async () => undefined,
        );
        await trx.commit().execute();
      } catch (error) {
        await trx.rollback().execute();
        throw error;
      }

      expect(await rows(connections)).toEqual([1, 3]);
      await followedBy(connections);
    });
  });

  it.each(['db.transaction()', 'connections.transaction()'] as const)(
    'a %s whose callback returns after n microticks with a work still running keeps all of the work or none of it, whatever n is',
    async (kind) => {
      await withTable(async (connections) => {
        const outcomes = new Set<string>();

        for (let ticks = 0; ticks <= 60; ticks++) {
          await sql`delete from level_notes`.execute(connections.get());
          let unit: Promise<unknown> | undefined;
          const body = async (trx: Trx) => {
            unit = settle(
              withinTransactionLevel(
                trx,
                async () => {
                  await insert(trx, 1);
                  await insert(trx, 2);
                  await insert(trx, 3);
                },
                async () => undefined,
              ),
            );
            // The first steps are microticks, the later ones macrotasks: the statements of a server take a few of those.
            for (let tick = 0; tick < ticks; tick++)
              await (tick < 30 ? Promise.resolve() : new Promise((resolve) => setImmediate(resolve)));
          };
          const outcome =
            kind === 'db.transaction()'
              ? await settle(connections.get().transaction().execute(body))
              : await settle(connections.transaction((trx) => body(trx as Trx)));

          await unit;
          // Let the unit's statements that were queued behind the end settle.
          await new Promise((resolve) => setTimeout(resolve, 5));
          const kept = await rows(connections);

          outcomes.add(outcome instanceof TransactionError ? 'refused' : 'committed');
          expect(kept, `n=${ticks} (${outcome instanceof Error ? outcome.message.slice(0, 20) : 'committed'})`).toSatisfy(
            (found: number[]) =>
              outcome instanceof TransactionError ? found.length === 0 : found.length === 0 || found.length === 3,
          );
        }

        // (A work that began after the end took its otherwise path: committed, nothing written.)
        // The connection is usable afterwards.
        await followedBy(connections);
        expect(outcomes.has('refused')).toBe(true);
      });
    },
    120_000,
  );

  it('a work started beside a nested transaction() is refused even while a db.transaction() runs inside that nested one', async () => {
    await withTable(async (connections) => {
      const inside = gate();
      const finish = gate();
      let beside: unknown;
      const outcome = await settle(
        connections.transaction(async (trx) => {
          const nested = settle(
            connections.transaction(async (inner) => {
              await insert(inner as Trx, 100);
              const kysely = connections
                .get()
                .transaction()
                .execute(async (k) => {
                  await insert(k, 101);
                  inside.open();
                  await finish.promise;
                });

              await kysely;
              throw new Error('nested fails');
            }),
          );

          await inside.promise;
          beside = await settle(
            withinTransactionLevel(
              trx as Trx,
              async () => void (await insert(trx as Trx, 1)),
              async () => undefined,
            ),
          );
          finish.open();
          await nested;
        }),
      );

      expect(outcome).toBeUndefined();
      expect((beside as Error).message).toContain(BESIDE_TRANSACTION);
      expect(await rows(connections)).toEqual([]);
    });
  });

  it.runIf(driver !== 'sqlite')(
    "under isolate(), a request that opens its own transaction beside a work of another request's frameless transaction is not refused",
    async () => {
      await withTable(async (connections) => {
        const isolation = await connections.isolate();
        const reached = gate();
        const go = gate();

        try {
          // Request 1: a transaction of Kysely's own, outside any frame, with a work running in it.
          const first = connections
            .get()
            .transaction()
            .execute(async (trx) => {
              await withinTransactionLevel(
                trx,
                async () => {
                  await insert(trx, 1);
                  reached.open();
                  await go.promise;
                },
                async () => undefined,
              );
            });

          await reached.promise;
          // Request 2: in production it gets a connection of its own.
          const second = await settle(connections.transaction(async (trx) => void (await insert(trx as Trx, 2))));

          go.open();
          await first;

          expect(second).toBeUndefined();
          expect(await rows(connections)).toEqual([1, 2]);
        } finally {
          go.open();
          await expect(isolation.rollback()).resolves.toEqual({ ended: false });
        }
      });
    },
  );

  it.runIf(driver !== 'sqlite')(
    'under isolate(), a connections.transaction() inside a frameless db.transaction() is not refused, and its after-commit work runs when it commits',
    async () => {
      await withTable(async (connections) => {
        const isolation = await connections.isolate();
        const committed = vi.fn();
        let nested = false;

        try {
          await connections
            .get()
            .transaction()
            .execute(async () => {
              await connections.transaction(async (trx) => {
                await insert(trx as Trx, 1);
                await afterCommit(committed);
                nested = true;
              });
            });

          expect(nested).toBe(true);
          expect(await rows(connections)).toEqual([1]);
          expect(committed).toHaveBeenCalledTimes(1);
        } finally {
          await expect(isolation.rollback()).resolves.toEqual({ ended: false });
        }
      });
    },
  );

  it.runIf(driver !== 'sqlite')(
    "under isolate(), a request's connections.transaction() beside a frameless db.transaction() of another request is not refused",
    async () => {
      await withTable(async (connections) => {
        const isolation = await connections.isolate();
        const reached = gate();
        const go = gate();
        const committed = vi.fn();

        try {
          const first = connections
            .get()
            .transaction()
            .execute(async (trx) => {
              await insert(trx, 1);
              reached.open();
              await go.promise;
            });

          await reached.promise;
          const second = await settle(
            connections.transaction(async (trx) => {
              await insert(trx as Trx, 2);
              await afterCommit(committed);
            }),
          );

          go.open();
          await first;

          expect(second).toBeUndefined();
          expect(committed).toHaveBeenCalledTimes(1);
          expect(await rows(connections)).toEqual([1, 2]);
        } finally {
          go.open();
          await expect(isolation.rollback()).resolves.toEqual({ ended: false });
        }
      });
    },
  );

  it.runIf(driver !== 'sqlite')(
    "under isolate(), a statement through the test's own db.transaction() beside the work of a request's transaction is refused and not sent",
    async () => {
      await withTable(async (connections) => {
        const isolation = await connections.isolate();
        const ready = gate();
        const send = gate();
        const sent = gate();
        const reached = gate();
        const go = gate();
        const done = gate();
        let beside: unknown;

        try {
          const own = connections
            .get()
            .transaction()
            .execute(async (trx) => {
              ready.open();
              await send.promise;
              beside = await settle(insert(trx, 2));
              sent.open();
              await done.promise;
            });

          await ready.promise;
          const request = connections.transaction(async (trx) => {
            await withinTransactionLevel(
              trx as Trx,
              async () => {
                await insert(trx as Trx, 1);
                reached.open();
                await go.promise;
              },
              async () => undefined,
            );
          });

          await reached.promise;
          send.open();
          await sent.promise;
          go.open();
          await request;
          done.open();
          await own;

          expect(beside).toBeInstanceOf(TransactionError);
          expect((beside as Error).message).toContain(BESIDE_STATEMENT);
          expect(await rows(connections)).toEqual([1]);
        } finally {
          go.open();
          done.open();
          await expect(isolation.rollback()).resolves.toEqual({ ended: false });
        }
      });
    },
  );

  it.runIf(driver !== 'sqlite')(
    "under isolate(), the own work of a request's transaction beside a work of another request's frameless transaction is not refused",
    async () => {
      await withTable(async (connections) => {
        const isolation = await connections.isolate();
        const reached = gate();
        const go = gate();

        try {
          const first = connections
            .get()
            .transaction()
            .execute(async (trx) => {
              await withinTransactionLevel(
                trx,
                async () => {
                  await insert(trx, 1);
                  reached.open();
                  await go.promise;
                },
                async () => undefined,
              );
            });

          await reached.promise;
          const second = await settle(
            connections.transaction(async (trx) => {
              await insert(trx as Trx, 9);
              await withinTransactionLevel(
                trx as Trx,
                async () => void (await insert(trx as Trx, 10)),
                async () => undefined,
              );
            }),
          );

          go.open();
          await first;

          expect(second).toBeUndefined();
          expect(await rows(connections)).toEqual([1, 9, 10]);
        } finally {
          go.open();
          await isolation.rollback();
        }
      });
    },
  );

  it.runIf(driver !== 'sqlite')(
    'under isolate(), a second work in the same transaction as a running work is still refused',
    async () => {
      await withTable(async (connections) => {
        const isolation = await connections.isolate();
        const reached = gate();
        const go = gate();
        let beside: unknown;

        try {
          const outcome = await settle(
            connections.transaction(async (trx) => {
              const work = withinTransactionLevel(
                trx as Trx,
                async () => {
                  await insert(trx as Trx, 1);
                  reached.open();
                  await go.promise;
                },
                async () => undefined,
              );

              await reached.promise;
              beside = await settle(
                withinTransactionLevel(
                  trx as Trx,
                  async () => void (await insert(trx as Trx, 2)),
                  async () => undefined,
                ),
              );
              go.open();
              await work;
            }),
          );

          expect(outcome).toBeUndefined();
          expect((beside as Error).message).toContain(BESIDE_UNIT);
          expect(await rows(connections)).toEqual([1]);
        } finally {
          go.open();
          await isolation.rollback();
        }
      });
    },
  );

  it.runIf(driver === 'pgsql')(
    'under isolate(), the end of another request does not lift the refusal of a work whose outermost transaction ended: its late statement is refused',
    async () => {
      await withTable(async (connections) => {
        const isolation = await connections.isolate();
        const inserted = gate();
        const otherIn = gate();
        const otherGo = gate();
        const otherDone = gate();
        let late: Promise<unknown> | undefined;
        let lateThroughConnection: Promise<unknown> | undefined;
        let unit!: Promise<unknown>;

        try {
          const first = settle(
            connections
              .get()
              .transaction()
              .execute(async (trx) => {
                unit = settle(
                  withinTransactionLevel(
                    trx,
                    async () => {
                      await insert(trx, 1);
                      inserted.open();
                      await otherIn.promise;
                      // Holds the connection while the callback returns and the other request ends.
                      await sql`select pg_sleep(0.4)`.execute(trx);
                      await otherDone.promise;
                      late = settle(insert(trx, 2));
                      await late;
                      // Kysely refuses the handle by itself; a statement through the connection reaches the driver, which has to.
                      lateThroughConnection = settle(insert(connections.get<any>() as Trx, 3));
                      await lateThroughConnection;
                    },
                    async () => undefined,
                  ),
                );
                await inserted.promise;
                await otherIn.promise;
                await new Promise((resolve) => setTimeout(resolve, 150));
              }),
          );

          await inserted.promise;
          const second = settle(
            connections.transaction(async (trx) => {
              await insert(trx as Trx, 9);
              otherIn.open();
              await otherGo.promise;
            }),
          ).then((value) => {
            otherDone.open();

            return value;
          });

          await otherIn.promise;
          await new Promise((resolve) => setTimeout(resolve, 50));
          otherGo.open();
          const [outcome] = await Promise.all([first, second]);

          await unit;
          expect(outcome).toBeInstanceOf(TransactionError);
          expect(((await late) as Error).message).toBe('Transaction is already rolled back');
          expect(await lateThroughConnection).toBeInstanceOf(TransactionError);
          expect(((await lateThroughConnection) as Error).message).toContain('D24');
          expect(await rows(connections)).toEqual([]);
        } finally {
          otherDone.open();
          await isolation.rollback();
        }
      });
    },
  );

  it('an ended transaction is refused before anything runs', async () => {
    await withTable(async (connections) => {
      const saved = await connections
        .get()
        .transaction()
        .execute(async (trx) => trx);
      const work = vi.fn(async () => 'work');
      const otherwise = vi.fn(async () => 'other');

      await expect(withinTransactionLevel(saved, work, otherwise)).rejects.toThrow(/already committed/);
      expect(work).not.toHaveBeenCalled();
      expect(otherwise).not.toHaveBeenCalled();
      await followedBy(connections);
    });
  });

  it('a handle of no Marmeon driver runs otherwise; a value that is no transaction is refused', async () => {
    const work = vi.fn(async () => 'work');
    const otherwise = vi.fn(async () => 'other');
    const foreign = {
      isTransaction: true,
      getExecutor: () => ({ provideConnection: (consume: (c: object) => unknown) => consume({}) }),
    };

    await expect(withinTransactionLevel(foreign as never, work, otherwise)).resolves.toBe('other');
    expect(otherwise).toHaveBeenCalledTimes(1);
    expect(work).not.toHaveBeenCalled();

    const provideConnection = vi.fn();
    const plain = { isTransaction: false, getExecutor: () => ({ provideConnection }) };

    await expect(withinTransactionLevel(plain as never, work, otherwise)).rejects.toBeInstanceOf(TypeError);
    expect(provideConnection).not.toHaveBeenCalled();
    let returned: Promise<unknown> | undefined;

    expect(() => (returned = withinTransactionLevel(null as never, work, otherwise))).not.toThrow();
    await expect(returned).rejects.toBeInstanceOf(TypeError);
    expect(otherwise).toHaveBeenCalledTimes(1);
  });

  it("under isolate(), a transaction that ends while the work runs leaves the test's transaction open", async () => {
    await withTable(async (connections) => {
      const isolation = await connections.isolate();
      const held = gate();
      const inserted = gate();

      try {
        await connections.transaction(async (trx) => void (await insert(trx as Trx, 50)));
        let unit!: Promise<unknown>;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            const work = withinTransactionLevel(
              trx as Trx,
              async () => {
                await insert(trx as Trx, 2);
                inserted.open();
                await held.promise;
              },
              async () => undefined,
            );

            unit = settle(work);
            await inserted.promise;
          }),
        );

        expect(outcome).toBeInstanceOf(TransactionError);
        expect((outcome as Error).message).toContain(OPEN_UNIT);
        held.open();
        expect(await unit).toBeInstanceOf(Error);
        expect(await rows(connections)).toEqual([50]);
      } finally {
        held.open();
        await expect(isolation.rollback()).resolves.toEqual({ ended: false });
      }

      expect(await rows(connections)).toEqual([]);
    });
  });

  it.runIf(driver === 'pgsql')(
    "a statement that fails inside the work and is caught there makes the work's end throw D24 and is undone; the transaction goes on",
    async () => {
      await withTable(async (connections) => {
        let ended: unknown;
        const outcome = await attempt(connections, 'connections.transaction()', async (trx) => {
          await insert(trx, 1);
          ended = await settle(
            withinTransactionLevel(
              trx,
              async () => {
                await insert(trx, 2);
                // The same key again: the server aborts the level, and the work swallows the error.
                await insert(trx, 2).catch(() => undefined);
              },
              async () => undefined,
            ),
          );
        });

        expect(outcome).toBeUndefined();
        expect(ended).toBeInstanceOf(TransactionError);
        expect((ended as Error).message).toContain('D24');
        expect(await rows(connections)).toEqual([1]);
        await followedBy(connections);
      });
    },
  );

  describe('the after-commit and after-rollback work registered in a level', () => {
    const boom = new Error('level fails');

    it('after-commit work registered inside transaction() of a repository bound with using(trx) that rolls back does not run when the outer transaction commits', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const committed = vi.fn();
        let inner: unknown;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            inner = await settle(
              notes.using(trx as Trx).transaction(async () => {
                await afterCommit(committed);
                throw boom;
              }),
            );
          }),
        );

        expect(outcome).toBeUndefined();
        expect(inner).toBe(boom);
        expect(committed).not.toHaveBeenCalled();
      });
    });

    it('after-commit work of a nested connections.transaction() that committed inside it does not run either', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const committed = vi.fn();
        let inner: unknown;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            inner = await settle(
              notes.using(trx as Trx).transaction(async () => {
                await connections.transaction(async () => {
                  await afterCommit(committed);
                });
                throw boom;
              }),
            );
          }),
        );

        expect(outcome).toBeUndefined();
        expect(inner).toBe(boom);
        expect(committed).not.toHaveBeenCalled();
      });
    });

    it('after-rollback work registered inside it runs once when it rolls back, although the outer transaction commits', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const rolledBack = vi.fn();
        let inner: unknown;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            inner = await settle(
              notes.using(trx as Trx).transaction(async () => {
                await afterRollback(rolledBack);
                throw boom;
              }),
            );
            expect(rolledBack).toHaveBeenCalledTimes(1);
          }),
        );

        expect(outcome).toBeUndefined();
        expect(inner).toBe(boom);
        expect(rolledBack).toHaveBeenCalledTimes(1);
      });
    });

    it('when it commits, its after-commit work runs once, after the outer commit and not before', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const events: string[] = [];

        await connections.transaction(async (trx) => {
          await notes.using(trx as Trx).transaction(async () => {
            await afterCommit(() => void events.push('after-commit'));
          });
          events.push('callback done');
        });

        expect(events).toEqual(['callback done', 'after-commit']);
      });
    });

    it('when it commits and the outer transaction rolls back, after-commit does not run and after-rollback runs once', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const committed = vi.fn();
        const rolledBack = vi.fn();
        const outcome = await settle(
          connections.transaction(async (trx) => {
            await notes.using(trx as Trx).transaction(async () => {
              await afterCommit(committed);
              await afterRollback(rolledBack);
            });
            expect(rolledBack).not.toHaveBeenCalled();
            throw boom;
          }),
        );

        expect(outcome).toBe(boom);
        expect(committed).not.toHaveBeenCalled();
        expect(rolledBack).toHaveBeenCalledTimes(1);
      });
    });

    const foreign = {
      isTransaction: true,
      getExecutor: () => ({ provideConnection: (consume: (c: object) => unknown) => consume({}) }),
    };

    it('a handle of no Marmeon driver (otherwise) holds nothing back: its after-commit work runs with the outer commit, as it does outside a level', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        let inner: unknown;
        const outcome = await settle(
          connections.transaction(async () => {
            inner = await settle(
              withinTransactionLevel(
                foreign as never,
                async () => undefined,
                async () => {
                  await afterCommit(committed);
                  throw boom;
                },
              ),
            );
            expect(committed).not.toHaveBeenCalled();
          }),
        );

        expect(outcome).toBeUndefined();
        expect(inner).toBe(boom);
        expect(committed).toHaveBeenCalledTimes(1);
      });
    });

    it('work for the transaction registered with addAfterCommitOf inside otherwise, which then throws, runs once on the outer commit', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        let inner: unknown;
        const outcome = await settle(
          connections.transaction(async () => {
            const frame = connections.openTransactionFrame('default')!;

            inner = await settle(
              withinTransactionLevel(
                foreign as never,
                async () => undefined,
                async () => {
                  addAfterCommitOf(frame, committed);
                  throw boom;
                },
              ),
            );
            expect(committed).not.toHaveBeenCalled();
          }),
        );

        expect(outcome).toBeUndefined();
        expect(inner).toBe(boom);
        expect(committed).toHaveBeenCalledTimes(1);
      });
    });

    it('a repository bound with using(trx) of a db.transaction() inside connections.transaction(), in a nested connections.transaction(), drops the work for that nested transaction when it rolls back', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const committed = vi.fn();
        let inner: unknown;
        const outcome = await settle(
          connections.transaction(async () =>
            connections
              .get()
              .transaction()
              .execute(async (dbTrx) => {
                await connections.transaction(async () => {
                  const nested = connections.openTransactionFrame('default')!;

                  inner = await settle(
                    notes.using(dbTrx as Trx).transaction(async () => {
                      await insert(dbTrx as Trx, 1);
                      addAfterCommitOf(nested, committed);
                      throw boom;
                    }),
                  );
                });
              }),
          ),
        );

        expect(outcome).toBeUndefined();
        expect(inner).toBe(boom);
        expect(committed).not.toHaveBeenCalled();
        expect(await rows(connections)).toEqual([]);
      });
    });

    it('an err returned from transaction() of a repository bound with using(trx) drops its after-commit work and runs its after-rollback work', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const committed = vi.fn();
        const rolledBack = vi.fn();
        const returned = err({ kind: 'taken' as const });
        let result: unknown;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            result = await notes.using(trx as Trx).transaction(async () => {
              await afterCommit(committed);
              await afterRollback(rolledBack);

              return returned;
            });
          }),
        );

        expect(outcome).toBeUndefined();
        expect(result).toBe(returned);
        expect(committed).not.toHaveBeenCalled();
        expect(rolledBack).toHaveBeenCalledTimes(1);
      });
    });

    it('an err returned from transaction() of a repository bound with using(trx), with failing after-rollback work, throws the failure itself', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const failure = new Error('cleanup failed');
        let thrown: unknown;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            thrown = await settle(
              notes.using(trx as Trx).transaction(async () => {
                await afterRollback(() => {
                  throw failure;
                });

                return err({ kind: 'taken' as const });
              }),
            );
          }),
        );

        expect(outcome).toBeUndefined();
        expect(thrown).toBe(failure);
      });
    });

    it('a level opened from a call chain outside the transaction it belongs to is refused before it sends a savepoint; the outer transaction commits', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const worked = vi.fn();
        let refused: unknown;
        const outcome = await settle(
          connections.transaction(async (trx) => {
            await insert(trx as Trx, 1);
            // A call chain that left the transaction: its writes through the handle belong to no level of it.
            refused = await settle(
              outsideTransaction(() =>
                notes.using(trx as Trx).transaction(async () => {
                  worked();
                }),
              ),
            );
            await insert(trx as Trx, 2);
          }),
        );

        expect(outcome).toBeUndefined();
        expect(refused).toBeInstanceOf(TransactionError);
        expect((refused as Error).message).toContain('from code outside that transaction');
        expect(worked).not.toHaveBeenCalled();
        expect(await rows(connections)).toEqual([1, 2]);
        await followedBy(connections);
      });
    });
  });

  describe('the work of a savepoint inside a db.transaction() of your own', () => {
    const boom = new Error('db.transaction() fails');

    /**
     * Runs `body` inside the callback of a db.transaction() of connections.transaction(), which then throws (or returns, with `rollsBack` false), and returns
     * what the db.transaction() threw: the test asserts it, so a body that failed on its own cannot pass for a rollback.
     */
    const inDbTransaction = async (
      connections: Connections,
      body: (dbTrx: Trx) => Promise<void>,
      rollsBack = true,
    ): Promise<unknown> => {
      let thrown: unknown;

      await connections.transaction(async () => {
        thrown = await settle(
          connections
            .get()
            .transaction()
            .execute(async (dbTrx) => {
              await body(dbTrx as Trx);
              if (rollsBack) throw boom;
            }),
        );
      });

      return thrown;
    };

    it('after-commit work of a nested connections.transaction() that committed inside a db.transaction() that rolls back does not run when the outer transaction commits', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        let registered = false;
        let thrown: unknown;

        await connections.transaction(async (trx) => {
          await insert(trx as Trx, OUTER_ROW);
          thrown = await settle(
            connections
              .get()
              .transaction()
              .execute(async () => {
                await connections.transaction(async (nested) => {
                  await insert(nested as Trx, 1);
                  await afterCommit(committed);
                  registered = true;
                });
                throw boom;
              }),
          );
        });

        expect(thrown).toBe(boom);
        expect(registered).toBe(true);
        expect(await rows(connections)).toEqual([OUTER_ROW]);
        expect(committed).not.toHaveBeenCalled();
      });
    });

    it('its after-rollback work does not run while the outer transaction runs; it runs once after that transaction ended', async () => {
      await withTable(async (connections) => {
        const events: string[] = [];
        let thrown: unknown;

        await connections.transaction(async (trx) => {
          await insert(trx as Trx, OUTER_ROW);
          thrown = await settle(
            connections
              .get()
              .transaction()
              .execute(async () => {
                await connections.transaction(async () => afterRollback(() => void events.push('nested rollback')));
                throw boom;
              }),
          );
          events.push('callback done');
        });
        events.push('transaction() returned');

        expect(thrown).toBe(boom);
        expect(events).toEqual(['callback done', 'nested rollback', 'transaction() returned']);
      });
    });

    it('a nested connections.transaction() started while a db.startTransaction() is open is refused, so its after-commit work never registers, and the outer transaction commits its own row', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        let registered = false;
        let nested: unknown;

        await connections.transaction(async (trx) => {
          await insert(trx as Trx, OUTER_ROW);
          const started = await connections.get().startTransaction().execute();

          nested = await settle(
            connections.transaction(async (inner) => {
              await insert(inner as Trx, 1);
              await afterCommit(committed);
              registered = true;
            }),
          );
          await started.rollback().execute();
        });

        expect(nested).toBeInstanceOf(TransactionError);
        expect((nested as Error).message).toContain(BESIDE_DB_TRANSACTION);
        expect(registered).toBe(false);
        expect(await rows(connections)).toEqual([OUTER_ROW]);
        expect(committed).not.toHaveBeenCalled();
      });
    });

    it('when the db.startTransaction() is committed, no after-commit work of a nested transaction() refused beside it runs', async () => {
      await withTable(async (connections) => {
        const events: string[] = [];
        let nested: unknown;

        await connections.transaction(async () => {
          const started = await connections.get().startTransaction().execute();

          nested = await settle(connections.transaction(async () => afterCommit(() => void events.push('after-commit'))));
          await started.commit().execute();
          events.push('callback done');
        });

        expect(nested).toBeInstanceOf(TransactionError);
        expect(events).toEqual(['callback done']);
      });
    });

    it('when the db.transaction() commits, the nested one after-commit work runs once, after the outer commit and not before', async () => {
      await withTable(async (connections) => {
        const events: string[] = [];

        await connections.transaction(async () => {
          await connections
            .get()
            .transaction()
            .execute(async () => {
              await connections.transaction(async () => afterCommit(() => void events.push('after-commit')));
            });
          events.push('callback done');
        });

        expect(events).toEqual(['callback done', 'after-commit']);
      });
    });

    it('when the db.transaction() commits and the outer transaction rolls back: no after-commit work, after-rollback work once', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        const rolledBack = vi.fn();
        const outcome = await settle(
          connections.transaction(async () => {
            await connections
              .get()
              .transaction()
              .execute(async () => {
                await connections.transaction(async () => {
                  await afterCommit(committed);
                  await afterRollback(rolledBack);
                });
              });
            throw boom;
          }),
        );

        expect(outcome).toBe(boom);
        expect(committed).not.toHaveBeenCalled();
        expect(rolledBack).toHaveBeenCalledTimes(1);
      });
    });

    it('a db.transaction() inside a db.transaction(): the inner one commits, the outer one rolls back: the nested one after-commit work is dropped', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        let ran = false;

        const thrown = await inDbTransaction(connections, async () => {
          await connections
            .get()
            .transaction()
            .execute(async () => {
              await connections.transaction(async () => {
                await afterCommit(committed);
                ran = true;
              });
            });
        });

        expect(thrown).toBe(boom);
        expect(ran).toBe(true);
        expect(committed).not.toHaveBeenCalled();
      });
    });

    it('a db.transaction() inside a db.transaction(): the inner one rolls back and is caught, the outer one commits: after-commit work dropped, after-rollback work once', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        const rolledBack = vi.fn();
        let registered = false;
        let inner: unknown;

        const thrown = await inDbTransaction(
          connections,
          async () => {
            inner = await settle(
              connections
                .get()
                .transaction()
                .execute(async () => {
                  await connections.transaction(async () => {
                    await afterCommit(committed);
                    await afterRollback(rolledBack);
                    registered = true;
                  });
                  throw boom;
                }),
            );
          },
          false,
        );

        expect(thrown).toBeUndefined();
        expect(inner).toBe(boom);
        expect(registered).toBe(true);
        expect(committed).not.toHaveBeenCalled();
        expect(rolledBack).toHaveBeenCalledTimes(1);
      });
    });

    it('a connections.transaction() between two db.transaction() levels: the work of the one above the upper level is dropped when the lower one rolls back', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();
        let registered = false;

        const thrown = await inDbTransaction(connections, async () => {
          await connections.transaction(async () => {
            await connections
              .get()
              .transaction()
              .execute(async () => {
                await connections.transaction(async () => {
                  await afterCommit(committed);
                  registered = true;
                });
              });
          });
        });

        expect(thrown).toBe(boom);
        expect(registered).toBe(true);
        expect(committed).not.toHaveBeenCalled();
      });
    });

    it('after-commit work registered inside transaction() of a repository bound to the db.transaction() trx, which resolved, does not run when that db.transaction() rolls back', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const committed = vi.fn();
        let registered = false;

        const thrown = await inDbTransaction(connections, async (dbTrx) => {
          await notes.using(dbTrx).transaction(async () => {
            await afterCommit(committed);
            registered = true;
          });
        });

        expect(thrown).toBe(boom);
        expect(registered).toBe(true);
        expect(committed).not.toHaveBeenCalled();
      });
    });

    it('through a repository bound to the db.transaction() trx: its after-rollback work runs once after the outer transaction ended, and its after-commit work waits for the outer commit when the db.transaction() commits', async () => {
      await withTable(async (connections) => {
        const notes = new Notes(connections as never);
        const events: string[] = [];
        let thrown: unknown;

        await connections.transaction(async () => {
          thrown = await settle(
            connections
              .get()
              .transaction()
              .execute(async (dbTrx) => {
                await notes.using(dbTrx as Trx).transaction(async () => afterRollback(() => void events.push('rollback')));
                throw boom;
              }),
          );
          await connections
            .get()
            .transaction()
            .execute(async (dbTrx) => {
              await notes.using(dbTrx as Trx).transaction(async () => afterCommit(() => void events.push('commit')));
            });
          events.push('callback done');
        });

        expect(thrown).toBe(boom);
        expect(events).toEqual(['callback done', 'rollback', 'commit']);
      });
    });

    it('the documented limit: after-commit work registered directly in a db.transaction() callback still waits only for the transaction() around it', async () => {
      await withTable(async (connections) => {
        const committed = vi.fn();

        const thrown = await inDbTransaction(connections, async () => afterCommit(committed));

        expect(thrown).toBe(boom);
        expect(committed).toHaveBeenCalledTimes(1);
      });
    });
  });
});
