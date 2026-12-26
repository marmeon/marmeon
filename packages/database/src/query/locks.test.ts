import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { kin, type KinTables } from './__fixtures__/kin.ts';
import { exists, sql } from './builder.ts';
import { databaseOf } from './database.ts';
import type { LockOptions } from './options.ts';
import { countOf, has, many, related } from './relations.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const NOT_SENT = 'The query was not sent.';

describe.each(drivers)('row locks, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  const db = () => databaseOf<KinTables>(connections);
  const notes = () => db().from('kin_notes');

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'locks'));
    connections.onQuery((event) => void log?.push(event));
  });
  afterAll(() => close());
  beforeEach(() => {
    log = [];
  });

  /** The ids of a table that another transaction cannot lock while `run` holds what it read. */
  async function held(table: 'kin_notes' | 'kin_groups' | 'twin_users', run: (on: ReturnType<typeof db>) => Promise<unknown>) {
    const ids = async (on: ReturnType<typeof db>) =>
      (
        await (on as any)
          .from(table)
          .orderBy((t: any) => t.id)
          .forUpdate({ skipLocked: true })
          .select((t: any) => ({ id: t.id }))
          .rows()
      ).map(({ id }: { id: number }) => id);
    const every = await ids(db());

    return connections
      .get<any>()
      .transaction()
      .execute(async (trx) => {
        await run(databaseOf<KinTables>(trx as any));
        // Not in the transaction, which `connections.get()` would join: on a connection of its own.
        const free = await connections
          .get<any>()
          .transaction()
          .execute(async (other) => ids(databaseOf<KinTables>(other as any)));

        return every.filter((id: number) => !free.includes(id));
      });
  }

  it('writes the clause last, and leaves it out on SQLite', async () => {
    const clause = async (query: { rows(): Promise<unknown> }) => {
      log.length = 0;
      await query.rows();

      return /(?: for .*)?$/.exec(log.at(-1)!.sql)![0];
    };
    const one = notes().where((n) => n.id.eq(1));
    const expected = (text: string) => (driver === 'sqlite' ? '' : text);

    expect(await clause(one.forUpdate())).toBe(expected(' for update'));
    expect(await clause(one.forShare())).toBe(expected(' for share'));
    expect(await clause(one.forUpdate({ skipLocked: true }).limit(1).offset(0))).toBe(expected(' for update skip locked'));
    expect(await clause(one.forShare({ noWait: true }))).toBe(expected(' for share nowait'));
    expect(await clause(one.forUpdate({ skipLocked: false, noWait: false }))).toBe(expected(' for update'));
    expect(await clause(one.forUpdate({}))).toBe(expected(' for update'));
  });

  it('gives what it gives without a lock, also outside a transaction', async () => {
    const query = notes()
      .orderBy((n) => n.id)
      .select((n) => ({ id: n.id, group: related(n, 'group', (g) => g.select((x) => ({ name: x.name }))) }));

    expect(await query.forUpdate().rows()).toEqual(await query.rows());
    expect(await query.forShare().first()).toEqual(await query.first());
  });

  it('takes one lock, with options it knows', () => {
    const query = notes() as any;

    for (const [method, options] of [
      ['forUpdate', { skiplocked: true }],
      ['forUpdate', { skipLocked: 'yes' }],
      ['forShare', { noWait: 1 }],
      ['forShare', null],
      ['forShare', true],
      ['forShare', []],
      ['forUpdate', new Map()],
      ['forUpdate', { [Symbol('a')]: true }],
    ])
      expect(() => query[method as string](options)).toThrow(
        new TypeError(`${method as string}() takes its options as { skipLocked: true } or { noWait: true }.`),
      );
    expect(() => query.forUpdate({ skipLocked: true, noWait: true })).toThrow(
      'forUpdate() takes skipLocked or noWait, not both: the one leaves out rows that are locked, the other fails for them.',
    );
    for (const again of ['forUpdate', 'forShare'])
      expect(() => query.forShare()[again]()).toThrow('A query takes one lock: call forUpdate() or forShare() once.');
    // @ts-expect-error -- one or the other
    const both: LockOptions = { skipLocked: true, noWait: true };

    expect(both).toBeDefined();
  });

  it('is refused where the databases lock other rows, or none', async () => {
    const groups = () => db().from({ g: 'kin_groups' });
    const pick = ({ n }: any) => ({ id: n.id });
    const named = () => db().from({ n: 'kin_notes' });
    const cases: [{ rows(): Promise<unknown> }, string][] = [
      [
        db()
          .from({ q: notes().select((n) => ({ id: n.id })) })
          .select(({ q }) => ({ id: q.id }))
          .forUpdate(),
        'forUpdate() locks the rows of tables',
      ],
      [
        groups()
          .innerJoin({ q: notes().select((n) => ({ id: n.group_id })) }, ({ g, q }) => q.id.eq(g.id))
          .select(({ g }) => ({ id: g.id }))
          .forShare(),
        'forShare() locks the rows of tables',
      ],
      [
        named()
          .groupBy(({ n }) => n.id)
          .select(pick)
          .forUpdate(),
        'groupBy() or an aggregate gives none of a table',
      ],
      [
        notes()
          .select((_, fn) => ({ n: fn.count() }))
          .forUpdate(),
        'groupBy() or an aggregate gives none of a table',
      ],
      [notes().distinct().forUpdate(), 'distinct() gives none of a table'],
      [
        (named() as any)
          .innerJoin({ g: 'kin_groups' }, ({ n, g }: any) => g.id.eq(n.group_id))
          .leftJoin({ u: 'twin_users' }, ({ n, u }: any) => u.id.eq(n.user_id))
          .select(pick)
          .forUpdate(),
        'cannot lock the side of an outer join',
      ],
      ...(['leftJoin', 'rightJoin'] as const).map((join): [{ rows(): Promise<unknown> }, string] => [
        (named() as any)
          [join]({ g: 'kin_groups' }, ({ n, g }: any) => g.id.eq(n.group_id))
          .select(pick)
          .forUpdate(),
        'cannot lock the side of an outer join',
      ]),
      // As a part of another query, in every place that takes one.
      [
        db()
          .from({ q: notes().forUpdate() })
          .select(({ q }) => ({ id: q.id })),
        'forUpdate() stands in a query that is a part of another one',
      ],
      [
        groups()
          .where(({ g }) =>
            exists(
              notes()
                .where((n) => n.group_id.eq(g.id))
                .forShare(),
            ),
          )
          .select(({ g }) => ({ id: g.id })),
        'forShare() stands in',
      ],
      [
        groups()
          .where(({ g }) =>
            g.id.in(
              notes()
                .select((n) => ({ id: n.group_id }))
                .forUpdate(),
            ),
          )
          .select(({ g }) => ({ id: g.id })),
        'forUpdate() stands in',
      ],
      [
        groups().select(({ g }) => ({
          id: g.id,
          n: notes()
            .limit(1)
            .select((n) => ({ id: n.id }))
            .forUpdate()
            .asValue(),
        })),
        'forUpdate() stands in',
      ],
      [groups().select(({ g }) => ({ id: g.id, n: many(notes().forUpdate()) })), 'forUpdate() stands in'],
      [
        groups().select(({ g }) => ({
          id: g.id,
          n: sql<number>`(${notes()
            .limit(1)
            .select((n) => ({ id: n.id }))
            .forUpdate()})`,
        })),
        'forUpdate() stands in',
      ],
    ];

    for (const [query, message] of cases) {
      log.length = 0;
      await expect(query.rows(), message).rejects.toThrow(message);
      await expect(query.rows(), message).rejects.toThrow(NOT_SENT);
      expect(log).toEqual([]);
    }

    await expect(
      db()
        .update('kin_notes')
        .set({ rank: 1 })
        .where((n) =>
          n.group_id.in(
            db()
              .from('kin_groups')
              .forUpdate()
              .select((g) => ({ id: g.id })),
          ),
        )
        .run(),
    ).rejects.toThrow('forUpdate() stands in');
  });

  it.skipIf(driver === 'sqlite')('holds the rows it gives, of every table that is joined', async () => {
    const joined = (on: ReturnType<typeof db>) =>
      on
        .from({ n: 'kin_notes' })
        .innerJoin({ g: 'kin_groups' }, ({ n, g }) => g.id.eq(n.group_id))
        .where(({ n }) => n.id.eq(1))
        .select(({ n }) => ({ id: n.id }))
        .forUpdate()
        .rows();

    expect(await held('kin_notes', joined)).toEqual([1]);
    expect(await held('kin_groups', joined)).toEqual([1]);
    expect(
      await held('kin_notes', (on) =>
        on
          .from('kin_notes')
          .where((n) => n.id.eq(1))
          .rows(),
      ),
    ).toEqual([]);
    expect(
      await held('kin_notes', (on) =>
        on
          .from('kin_notes')
          .where((n) => n.id.eq(1))
          .forShare()
          .first(),
      ),
    ).toEqual([1]);
  });

  it.skipIf(driver === 'sqlite')('holds the rows an offset passes over', async () => {
    expect(
      await held('kin_notes', (on) =>
        on
          .from('kin_notes')
          .orderBy((n) => n.id)
          .limit(1)
          .offset(1)
          .forUpdate()
          .rows(),
      ),
    ).toEqual([1, 2]);
  });

  it.skipIf(driver === 'sqlite')('leaves free what a relation, a count or a condition reads', async () => {
    const reading = (on: ReturnType<typeof db>) =>
      on
        .from('kin_groups')
        .where((g) => g.id.eq(1))
        .where((g) => has(g, 'notes'))
        .select((g) => ({ id: g.id, n: countOf(g, 'notes'), notes: related(g, 'notes') }))
        .forUpdate()
        .rows();

    expect(await held('kin_notes', reading)).toEqual([]);
    expect(await held('kin_groups', reading)).toEqual([1]);
  });

  it.skipIf(driver === 'sqlite')('leaves free what a query inside a condition reads', async () => {
    const reading = (on: ReturnType<typeof db>) =>
      on
        .from('kin_groups')
        .where((g) => g.id.eq(1))
        .where((g) =>
          exists(
            db()
              .from('kin_notes')
              .where((n) => n.group_id.eq(g.id)),
          ),
        )
        .where((g) =>
          g.id.in(
            db()
              .from('kin_notes')
              .select((n) => ({ id: n.group_id })),
          ),
        )
        .forUpdate()
        .rows();

    expect(await held('kin_notes', reading)).toEqual([]);
    expect(await held('kin_groups', reading)).toEqual([1]);
  });

  it.skipIf(driver === 'sqlite')('makes a second lock wait, which then sees what was committed', async () => {
    const note = (on: ReturnType<typeof db>) => on.from('kin_notes').where((n) => n.id.eq(1));
    let release!: () => void;
    let taken!: () => void;
    const locked = new Promise<void>((resolve) => (taken = resolve));
    const held_ = new Promise<void>((resolve) => (release = resolve));
    const first = connections
      .get<any>()
      .transaction()
      .execute(async (trx) => {
        const inside = databaseOf<KinTables>(trx as any);

        await note(inside).forUpdate().rows();
        taken();
        await held_;
        await inside
          .update('kin_notes')
          .set({ body: 'changed' })
          .where((n) => n.id.eq(1))
          .run();
      });

    await Promise.race([locked, first]);
    let settled = false;
    const second = connections
      .get<any>()
      .transaction()
      .execute(async (trx) =>
        note(databaseOf<KinTables>(trx as any))
          .select((n) => ({ body: n.body }))
          .forUpdate()
          .rows(),
      )
      .finally(() => (settled = true));

    await sleep(200);
    expect(settled).toBe(false);
    release();
    await first;
    expect(await second).toEqual([{ body: 'changed' }]);
    await db()
      .update('kin_notes')
      .set({ body: 'a' })
      .where((n) => n.id.eq(1))
      .run();
  });

  it.skipIf(driver === 'sqlite')('leaves out rows another transaction holds, or fails at once', async () => {
    await connections
      .get<any>()
      .transaction()
      .execute(async (trx) => {
        await databaseOf<KinTables>(trx as any)
          .from('kin_groups')
          .where((g) => g.id.eq(1))
          .forUpdate()
          .rows();
        const other = <R>(run: (groups: any) => Promise<R>) =>
          connections
            .get<any>()
            .transaction()
            .execute(async (inner) =>
              run(
                databaseOf<KinTables>(inner as any)
                  .from('kin_groups')
                  .orderBy((g) => g.id)
                  .select((g) => ({ id: g.id })),
              ),
            );

        expect(await other((groups) => groups.forUpdate({ skipLocked: true }).rows())).toEqual([{ id: 2 }, { id: 3 }]);
        await expect(other((groups) => groups.forShare({ noWait: true }).rows())).rejects.toMatchObject({
          code: driver === 'pgsql' ? '55P03' : 'ER_LOCK_NOWAIT',
        });
      });
  });
});
