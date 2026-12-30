import type { Application } from '@marmeon/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crewModules, type CrewTables, seedCrews } from '../__fixtures__/crews.ts';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import { Migrator, type Connections, type Transaction } from '../index.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { and, cursorPaginate, databaseOf, many, Repository, sql } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

class Sailors extends Repository<'sailors', CrewTables> {
  static table = 'sailors' as const;
}

const REFUSED =
  /outside of (?:that|its) transaction|transaction .*(?:finished|committed|rolled back)|already (?:committed|rolled)/i;
const encrypter = { encrypt: async (text: string) => text, decrypt: async (text: string) => text };

describe.each(drivers)('a part that was built on another handle, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let sent: string[] = [];
  const root = () => databaseOf<CrewTables>(connections);
  const on = (trx: any) => databaseOf<CrewTables>(trx);
  const repository = () => new Sailors(connections);

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    await new Migrator(
      { modules: crewModules(driver), root: workspaceTempDir('marmeon-query-transactions-') } as unknown as Application,
      connections,
    ).migrate();
    await seedCrews(connections.get(), driver);
    await repository().count();
    connections.onQuery(({ sql: text }) => {
      if (!/^(?:begin|commit|rollback|savepoint|release|start)/i.test(text)) sent.push(text);
    });
  });
  afterAll(() => close());

  const ids = (db: any) => db.from({ m: 'sailors' }).select(({ m }: any) => ({ id: m.id }));
  /** The rows of `outer` whose id `inner` has too: four once a sailor is added in the transaction. */
  const mix = async (outer: any, inner: any): Promise<number> =>
    (
      await outer
        .from('sailors')
        .where((s: any) => s.id.in(ids(inner)))
        .select((s: any) => ({ id: s.id }))
        .rows()
    ).length;
  const add = (db: any, id: number) =>
    db
      .insertInto('sailors')
      .values({ id, crew_id: 1, name: `n${id}`, pin: 'p' })
      .run();
  const paged = async (of: any, query: any) =>
    (
      await of.paginate(
        query.orderBy((s: any) => s.id),
        {},
      )
    ).data.length;

  const undo = new Error('undo');

  /** `work` in a transaction that is rolled back, with a sailor of its own in it. */
  async function rolledBack(
    start: (callback: (trx: Transaction<any>) => Promise<never>) => Promise<unknown>,
    work: (trx: any) => Promise<void>,
  ): Promise<void> {
    await start(async (trx) => {
      await add(on(trx), 10);
      await work(trx);
      throw undo;
    }).catch((error: unknown) => {
      if (error !== undo) throw error;
    });
  }

  const ambient = (work: (trx: any) => Promise<void>) => rolledBack((run) => connections.transaction(run), work);
  const own = (work: (trx: any) => Promise<void>) => rolledBack((run) => connections.get<any>().transaction().execute(run), work);

  const runs: readonly (readonly [string, typeof ambient, (trx: any) => Promise<unknown>])[] = [
    ['root in root', ambient, () => mix(root(), root())],
    ['a handle in root', ambient, (trx) => mix(root(), on(trx))],
    ['root in a handle', ambient, (trx) => mix(on(trx), root())],
    ['a handle in itself', ambient, (trx) => mix(on(trx), on(trx))],
    [
      'the handle of the outer transaction in a nested one, also in a query built before',
      ambient,
      async (trx) => {
        const before = root()
          .from('sailors')
          .where((s) => s.id.in(ids(on(trx))));

        return connections.transaction(async (inner) => {
          expect([await mix(root(), on(trx)), await mix(root(), on(inner)), await mix(on(inner), on(trx))]).toEqual([4, 4, 4]);
          expect(await mix(on(trx), on(inner))).toBe(4);

          return (await before.rows()).length;
        });
      },
    ],
    ['using(trx).paginate() of a query of the root', ambient, (trx) => paged(repository().using(trx), repository().query())],
    ['paginate() of a query of using(trx)', ambient, (trx) => paged(repository(), repository().using(trx).query())],
    ['a query in repository.transaction()', ambient, (trx) => repository().transaction(() => mix(root(), on(trx)))],
    [
      'many() over a handle',
      ambient,
      async (trx) =>
        (
          await root()
            .from('sailors')
            .where((s) => s.id.eq(1))
            .select(() => ({ all: many(ids(on(trx))) }))
            .rows()
        )[0]!.all.length,
    ],
    [
      'an update with a query of a handle',
      ambient,
      (trx) =>
        root()
          .update('sailors')
          .set({ aboard: true })
          .where((s) => and(s.id.in(ids(on(trx))), s.id.gt(0)))
          .run(),
    ],
    ['root in the handle of a transaction of its own', own, (trx) => mix(on(trx), root())],
    ['the handle of a transaction of its own in another of it', own, (trx) => mix(on(trx), on(trx))],
    ['using(trx).paginate() of its own query', own, (trx) => paged(repository().using(trx), repository().using(trx).query())],
    [
      'the savepoint of a repository bound to it',
      own,
      (trx) =>
        repository()
          .using(trx)
          .transaction(() => mix(on(trx), on(trx))),
    ],
  ];

  it.each(runs)('runs %s and sees the rows of the transaction', async (_name, within, work) => {
    await within(async (trx) => expect(await work(trx)).toBe(4));
  });

  it('runs the handles of a controlled transaction and its savepoints in each other', async () => {
    const trx = await connections.get<any>().startTransaction().execute();

    try {
      await add(on(trx), 10);
      const point = await trx.savepoint('a').execute();

      expect([await mix(on(point), on(trx)), await mix(on(trx), on(point)), await mix(on(point), root())]).toEqual([4, 4, 4]);
    } finally {
      await trx.rollback().execute();
    }
  });

  it('runs a query of the root in connection().execute() and the reverse', async () => {
    await connections
      .get<any>()
      .connection()
      .execute(async (one) => {
        expect(await mix(on(one), root())).toBe(3);
        if (driver !== 'sqlite') expect(await mix(root(), on(one))).toBe(3);
      });
  });

  const refused: readonly (readonly [string, (trx: any) => Promise<unknown>])[] = [
    ['in() of a root statement', (trx) => mix(root(), on(trx))],
    [
      'a union()',
      (trx) =>
        ids(root())
          .unionAll(() => ids(on(trx)))
          .rows(),
    ],
    [
      'a named query',
      (trx) =>
        root()
          .cte('c', () => ids(on(trx)))
          .from('c')
          .rows(),
    ],
    [
      'from()',
      (trx) =>
        root()
          .from({ q: ids(on(trx)) })
          .select(({ q }: any) => ({ id: q.id }))
          .rows(),
    ],
    [
      'many()',
      (trx) =>
        root()
          .from('sailors')
          .select(() => ({ all: many(ids(on(trx))) }))
          .rows(),
    ],
    ['sql', (trx) => root().rows(sql<{ id: number }>`select * from (${ids(on(trx))}) as q`)],
    [
      'the value of an insert',
      (trx) =>
        root()
          .insertInto('sailors')
          .values({ id: 11, crew_id: ids(on(trx)).limit(1).asValue(), name: 'x', pin: 'p' } as never)
          .run(),
    ],
    [
      'an update',
      (trx) =>
        root()
          .update('sailors')
          .set({ aboard: true })
          .where((s) => and(s.id.in(ids(on(trx))), s.id.gt(0)))
          .run(),
    ],
    [
      'cursorPaginate()',
      (trx) =>
        cursorPaginate(
          root()
            .from('sailors')
            .where((s) => s.id.in(ids(on(trx)))),
          { column: 'id', encrypter },
        ),
    ],
    ['using(trx).paginate() of a query of the root', (trx) => paged(repository().using(trx), repository().query())],
    ['paginate() of a query of using(trx)', (trx) => paged(repository(), repository().using(trx).query())],
    ...(driver === 'pgsql'
      ? []
      : [
          [
            'stream()',
            async (trx: any) => {
              for await (const row of root()
                .from('sailors')
                .where((s) => s.id.in(ids(on(trx))))
                .stream())
                return row;

              return undefined;
            },
          ] as const,
        ]),
    ...(driver === 'sqlite'
      ? []
      : [
          [
            'the statement of another transaction',
            (trx: any) =>
              connections
                .get<any>()
                .transaction()
                .execute((other) => mix(on(other), on(trx))),
          ] as const,
        ]),
  ];

  it.each(refused)('refuses %s with the handle of a transaction and sends nothing', async (_name, work) => {
    await own(async (trx) => {
      sent = [];
      await expect(work(trx)).rejects.toThrow(REFUSED);
      expect(sent).toEqual([]);
    });
  });

  it('refuses a query that was kept after its transaction ended', async () => {
    const trx = await connections.get<any>().startTransaction().execute();
    const kept = ids(on(trx));

    await trx.rollback().execute();
    sent = [];
    await expect(
      root()
        .from('sailors')
        .where((s) => s.id.in(kept))
        .rows(),
    ).rejects.toThrow(REFUSED);
    expect(sent).toEqual([]);
  });

  /** Holds the queue of a handle, as a statement or a stream of it would, until the function it returns is called. */
  const busy = (handle: any): (() => Promise<void>) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const held = handle.getExecutor().provideConnection(() => promise);

    return async () => {
      resolve();
      await held;
    };
  };
  /** What `work` gives or fails with, or `still waiting`: only a run that is wrong gets there. */
  const settled = (work: Promise<unknown>, ms = 1000): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, ms, 'still waiting')));

    return Promise.race([work.catch((error: unknown) => error), late]).finally(() => clearTimeout(timer));
  };

  it('sends a statement with a part of a transaction whose handle is busy, in its place among those not awaited', async () => {
    await ambient(async (trx) => {
      const free = busy(trx);

      sent = [];
      const first = root()
        .update('sailors')
        .set({ aboard: true })
        .where((s) => and(s.id.in(ids(on(trx))), s.id.gt(0)))
        .run();

      await root().from('crews').rows();
      const order = sent.map((text) => (/\bupdate\b/.test(text) ? 'update' : 'select'));

      await free();
      expect(await first).toBe(4);
      expect(order).toEqual(['update', 'select']);
    });
  });

  it('hears the signal of a statement on a busy savepoint with a part of its transaction', async () => {
    const trx = await connections.get<any>().startTransaction().execute();
    const point = await trx.savepoint('a').execute();
    const free = busy(trx);

    try {
      const abort = new AbortController();
      const reason = new Error('enough');
      const rows = on(point)
        .from('sailors')
        .where((s) => s.id.in(ids(on(trx))))
        .rows({ signal: abort.signal });

      abort.abort(reason);
      expect(await settled(rows)).toBe(reason);
    } finally {
      await free();
      await trx.rollback().execute();
    }
  });

  it.runIf(driver !== 'pgsql')('runs a statement with a part of a transaction inside the loop over a stream of it', async () => {
    await ambient(async (trx) => {
      for await (const row of on(trx).from('sailors').stream()) {
        expect(row).toBeDefined();
        expect(await settled(mix(root(), on(trx)))).toBe(4);
        break;
      }
    });
  });

  it.runIf(driver !== 'sqlite')(
    'refuses a part of connections.transaction() on a connection that was taken before it',
    async () => {
      await connections
        .get<any>()
        .connection()
        .execute((one) =>
          ambient(async (trx) => {
            sent = [];
            await expect(mix(on(one), on(trx))).rejects.toThrow(REFUSED);
            await expect(paged(repository().using(trx), repository().using(one).query())).rejects.toThrow(REFUSED);
            expect(sent).toEqual([]);
          }),
        );
    },
  );

  it('runs a part of connections.transaction() on a connection that was taken inside it', async () => {
    await ambient((trx) =>
      connections
        .get<any>()
        .connection()
        .execute(async (one) => expect(await mix(on(one), on(trx))).toBe(4)),
    );
  });

  it('refuses an insert of rows with different columns before it waits for a connection', async () => {
    const trx = await connections.get<any>().startTransaction().execute();

    try {
      // Not of the table written: SQLite refuses that for another reason.
      const crew = on(trx)
        .from({ c: 'crews' })
        .select(({ c }) => ({ id: c.id }))
        .limit(1)
        .asValue();
      const insert = root()
        .insertInto('sailors')
        .values([
          { id: 11, crew_id: crew, name: 'x', pin: 'p' },
          { id: 12, crew_id: crew, name: 'y', pin: 'p', aboard: true },
        ] as never)
        .run();

      sent = [];
      expect(await settled(insert)).toMatchObject({ name: 'TypeError', message: expect.stringMatching(REFUSED) });
      expect(sent).toEqual([]);
    } finally {
      await trx.rollback().execute();
    }
  });

  it('refuses a part of a committed transaction without ending the transaction it was used in', async () => {
    let kept: any;

    await connections
      .get<any>()
      .transaction()
      .execute(async (trx) => {
        kept = ids(on(trx));
        await kept.rows();
      });
    const used = connections
      .get<any>()
      .transaction()
      .execute(async (trx) => {
        await add(on(trx), 13);

        return on(trx)
          .from('sailors')
          .where((s) => s.id.in(kept))
          .rows();
      });

    await expect(used).rejects.toThrow(/A query built on the handle of a transaction/);
    expect(await mix(root(), root())).toBe(3);
  });
});
