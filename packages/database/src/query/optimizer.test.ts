// MySQL rewrites a query inside another one, and a condition that stands in an `on`, and gets rows wrong that way. Every answer here is
// compared with what JavaScript says of the same rows. The cases on Postgres and MySQL run in `pnpm test:pgsql` and
// `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL.
import { sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { and, coalesce, exists, not, or, readsOn, sql } from './builder.ts';
import { constant } from './constant.ts';
import { databaseOf } from './database.ts';

type Value = number | null;
/** What SQL says of `value in (list)`: `null` where nobody can tell. */
const isIn = (value: Value, list: readonly Value[]): boolean | null => {
  if (!list.length) return false;
  if (value === null) return null;

  return list.includes(value) || (list.includes(null) ? null : false);
};
const negated = (holds: boolean | null): boolean | null => (holds === null ? null : !holds);

const OU: readonly { id: number; n: Value }[] = [
  { id: 1, n: 5 },
  { id: 2, n: 1 },
  { id: 3, n: 7 },
];
const OB: readonly { id: number; n: Value }[] = [
  { id: 1, n: 1 },
  { id: 2, n: 2 },
  { id: 3, n: null },
];
const OA: readonly { id: number; n: Value }[] = [
  { id: 1, n: null },
  { id: 2, n: 5 },
  { id: 3, n: 7 },
];
/** The row of `oa` beside each row of `ob`, or none. */
const beside = () => OB.map((b) => OA.find((a) => a.id === b.n));

describe.each(drivers)('queries inside queries, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  const db = readsOn<any>(() => connections.get()) as any;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver, { managed: false }));
    for (const text of [
      'create table ou (id integer primary key, n integer)',
      'create table ob (id integer primary key, n integer)',
      // No key: with one MySQL picks another plan.
      'create table oa (id integer, n integer)',
      'insert into ou values (1, 5), (2, 1), (3, 7)',
      'insert into ob values (1, 1), (2, 2), (3, null)',
      'insert into oa values (1, null), (2, 5), (3, 7)',
      // Rows that MySQL gives twice for a condition it has turned into a join. `dq` holds those of `da` and of `db`.
      'create table da (id integer primary key, num integer, own integer)',
      'create table db (id integer primary key, num integer, own integer)',
      'create table dq (id integer, own integer)',
      'insert into da values (1, null, 5), (2, null, 4), (3, 5, 4), (4, null, 4), (5, 5, 2), (6, 5, 1)',
      'insert into db values (1, 1, 1), (2, 2, 2), (3, 2, 4), (4, null, 2), (5, 2, 2), (6, 1, 3)',
      'insert into dq select id, own from da',
      'insert into dq select id, own from db',
      'create table dw (id integer primary key, own integer not null)',
      // One value with another number of decimals.
      'create table two (d decimal(10,2))',
      'create table three (id integer primary key, d decimal(10,3))',
      'insert into two values (1.50)',
      'insert into three values (1, 1.500)',
    ])
      await kyselySql.raw(text).execute(connections.get() as any);
  });
  afterAll(() => close());

  // NULL, 5 and NULL: what the rows of `ob` find in `oa`.
  const list = () =>
    db
      .from({ b: 'ob' })
      .leftJoin({ a: 'oa' }, ({ a, b }: any) => a.id.eq(b.n))
      .select(({ a }: any) => ({ x: a.n }));
  const found = (of: unknown) =>
    db
      .from({ q: list() })
      .where(({ q }: any) => q.x.eq(of))
      .select(({ q }: any) => ({ x: q.x }));

  it.each<[string, (u: any) => unknown, (number | null)[]]>([
    ['in()', (u) => u.n.in(list()), [1, null, null]],
    ['not(in())', (u) => not(u.n.in(list())), [null, null, null]],
    ['exists()', (u) => exists(found(u.n)), [1, null, null]],
    ['not(exists())', (u) => not(exists(found(u.n))), [null, 2, 3]],
    ['or() around in()', (u) => or(u.id.eq(0), u.n.in(list())), [1, null, null]],
    [
      'exists() around in()',
      (u) =>
        exists(
          db
            .from({ x: 'ob' })
            .where(({ x }: any) => and(x.id.eq(u.id), u.n.in(list())))
            .select(({ x }: any) => ({ id: x.id })),
        ),
      [1, null, null],
    ],
  ])('matches what %s says', async (_, condition, expected) => {
    const rows = await db
      .from({ u: 'ou' })
      .leftJoin({ j: 'ob' }, ({ u, j }: any) => and(j.id.eq(u.id), condition(u) as any))
      .orderBy(({ u }: any) => u.id)
      .select(({ j }: any) => ({ id: j.id }))
      .rows();

    expect(rows.map(({ id }: any) => id)).toEqual(expected);
  });

  /** A query of one column `x`, and what it holds. */
  const lists: Record<string, [() => any, readonly Value[]]> = {
    'a column of an outer join': [list, beside().map((a) => a?.n ?? null)],
    'a constant() where one row is': [
      () =>
        db
          .from({ a: 'oa' })
          .where(({ a }: any) => a.id.eq(2))
          .select(() => ({ x: constant(5) })),
      [5],
    ],
    'a constant() of no row, joined': [
      () =>
        db
          .from({ b: 'ob' })
          .leftJoin({ c: db.from({ a: 'oa' }).select(({ a }: any) => ({ x: constant(5), k: a.id })) }, ({ b, c }: any) =>
            c.k.eq(b.n),
          )
          .select(({ c }: any) => ({ x: c.x })),
      beside().map((a) => (a ? 5 : null)),
    ],
    'a coalesce() of an outer join': [
      () =>
        db
          .from({ b: 'ob' })
          .leftJoin({ c: db.from({ a: 'oa' }).select(({ a }: any) => ({ x: coalesce(a.n, 7), k: a.id })) }, ({ b, c }: any) =>
            c.k.eq(b.n),
          )
          .select(({ c }: any) => ({ x: c.x })),
      beside().map((a) => (a ? (a.n ?? 7) : null)),
    ],
    'except() after one row': [
      () =>
        db
          .from({ a: 'ou' })
          .where(({ a }: any) => a.id.eq(1))
          .select(({ a }: any) => ({ x: a.n }))
          .except(() =>
            db
              .from({ b: 'ob' })
              .where(({ b }: any) => b.id.gt(100))
              .select(({ b }: any) => ({ x: b.n })),
          ),
      [5],
    ],
    'intersect() after one row': [
      () =>
        db
          .from({ a: 'oa' })
          .where(({ a }: any) => a.id.eq(3))
          .select(({ a }: any) => ({ x: a.n }))
          .intersect(() => db.from({ b: 'oa' }).select(({ b }: any) => ({ x: b.n }))),
      [7],
    ],
    'union() with NULL': [
      () =>
        db
          .from({ a: 'oa' })
          .select(({ a }: any) => ({ x: a.n }))
          .union(() => db.from({ b: 'ob' }).select(({ b }: any) => ({ x: b.n }))),
      [null, 5, 7, 1, 2],
    ],
  };
  const read = (query: any) => db.from({ q: query });

  it('gives a row once where in() holds exists() over a union() that names it', async () => {
    const rows = await db
      .from({
        q: db
          .from({ t: 'dq' })
          .select(({ t }: any) => ({ id: t.id, own: t.own }))
          .limit(100),
      })
      .where(({ q }: any) => {
        const either = db
          .from({ a: 'da' })
          .select(({ a }: any) => ({ x: a.own }))
          .union(() =>
            db
              .from({ b: 'db' })
              .where(({ b }: any) => b.num.eq(q.id))
              .select(({ b }: any) => ({ x: b.own })),
          );

        return q.own.in(
          db
            .from({ o: 'da' })
            .where(({ o }: any) =>
              exists(
                db
                  .from({ e: either })
                  .where(({ e }: any) => e.x.eq(o.own))
                  .select(({ e }: any) => ({ x: e.x })),
              ),
            )
            .select(({ o }: any) => ({ x: o.own })),
        );
      })
      .select(({ q }: any) => ({ own: q.own }))
      .rows();

    // All of `da`, and of `db` all but the one with 3.
    expect(rows).toHaveLength(11);
  });

  it.each(['plain', 'put together'])('finds the value of a query in() a list with other decimals, %s', async (form) => {
    const list = () => db.from({ a: 'two' }).select(({ a }: any) => ({ x: a.d }));
    const rows = await db
      .from({ u: 'ou' })
      .where(({ u }: any) =>
        db
          .from({ b: 'three' })
          .where(({ b }: any) => b.id.eq(u.id))
          .select(({ b }: any) => ({ x: b.d }))
          .limit(1)
          .asValue()
          .in(form === 'plain' ? list() : list().union(list)),
      )
      .select(({ u }: any) => ({ id: u.id }))
      .rows();

    expect(rows).toEqual([{ id: 1 }]);
  });

  it('finds no row that a right join kept in a query of constant() values', async () => {
    const chosen = db
      .from({ a: 'oa' })
      .where(({ a }: any) => a.id.eq(2))
      .select(({ a }: any) => ({ x: constant(5), k: a.id }));
    const ids = (condition: (x: any) => unknown) =>
      db
        .from({ s: chosen })
        .rightJoin({ u: 'ou' }, ({ s, u }: any) => s.k.eq(u.id))
        .where(({ s }: any) => condition(s.x))
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({ id: u.id }))
        .rows();

    expect(await ids((x) => x.eq(5))).toEqual([{ id: 2 }]);
    expect(await ids((x) => x.isNull())).toEqual([{ id: 1 }, { id: 3 }]);
  });

  // The rows alone do not show it.
  it.each(['delete', 'update'])('each query inside the %s has the rows of the written table to itself', async (kind) => {
    const rows = [7, 3, 5, 1, 4, 2].map((own, index) => ({ id: index + 1, own }));
    const root = databaseOf(connections.get<any>()) as any;

    await root.deleteFrom('dw').all().run();
    await root.insertInto('dw').values(rows).run();
    const condition = (w: any) =>
      w.id.in(
        root
          .from({ b: 'dw' })
          .where(({ b }: any) => b.own.eq(5))
          .select(({ b }: any) => ({ id: b.id }))
          .unionAll(() =>
            root
              .from({ a: 'dw' })
              .orderBy(({ a }: any) => a.own)
              .select(({ a }: any) => ({ id: a.id }))
              .limit(1),
          ),
      );

    let sent = '';
    const stop = connections.onQuery((event) => void (sent = event.sql));

    if (kind === 'delete') await root.deleteFrom('dw').where(condition).run();
    else await root.update('dw').set({ own: 99 }).where(condition).run();
    stop();
    if (driver === 'mysql') {
      expect(sent.match(/from \(select \* from `__marmeon_w` limit 18446744073709551615\) as `[ab]`/g)).toHaveLength(2);
      expect(sent).not.toContain('`__marmeon_w` as `');
    }

    const left = await root
      .from({ w: 'dw' })
      .where(({ w }: any) => w.own.lt(99))
      .orderBy(({ w }: any) => w.id)
      .select(({ w }: any) => ({ id: w.id }))
      .rows();

    // 3 holds the 5 and 4 the least.
    expect(left).toEqual([{ id: 1 }, { id: 2 }, { id: 5 }, { id: 6 }]);
  });

  // SECURITY: on MySQL each reader of a `with` reads a copy of its own; readers that share one can get wrong rows.
  describe.each<[string, (d: any) => any]>([
    [
      'a value made in it',
      (d) => d.cte('r', (e: any) => e.from({ b: 'db' }).select(({ b }: any) => ({ id: b.id, own: coalesce(b.own, 0) }))),
    ],
    [
      'a limit',
      (d) =>
        d.cte('r', (e: any) =>
          e
            .from({ b: 'db' })
            .orderBy(({ b }: any) => b.id)
            .select(({ b }: any) => ({ id: b.id, own: b.own }))
            .limit(100),
        ),
    ],
    [
      'distinct()',
      (d) =>
        d.cte('r', (e: any) =>
          e
            .from({ b: 'db' })
            .select(({ b }: any) => ({ id: b.id, own: b.own }))
            .distinct(),
        ),
    ],
    [
      'a recursion',
      (d) =>
        d.recursiveCte('r', {
          start: (e: any) =>
            e
              .from({ b: 'db' })
              .where(({ b }: any) => b.id.eq(1))
              .select(({ b }: any) => ({ id: b.id, own: b.own })),
          next: (e: any) =>
            e
              .from({ r: 'r' })
              .innerJoin({ b: 'db' }, ({ r, b }: any) => b.id.gt(r.id))
              .select(({ b }: any) => ({ id: b.id, own: b.own })),
        }),
    ],
  ])('a column that another query compares, with %s', (_, named) => {
    // What `db` holds in `own`: 1, 2, 4, 2, 2, 3.
    const root = named(db);
    const fours = () =>
      root
        .from({ x: 'r' })
        .where(({ x }: any) => x.own.eq(4))
        .select(({ x }: any) => ({ own: x.own }));
    const values = async (query: any) => (await query.rows()).map((row: any) => row.own).sort();

    it('finds each value once', async () => {
      const every = () =>
        root
          .from({ y: 'r' })
          .select(({ y }: any) => ({ own: y.own }))
          .distinct();

      expect(await values(fours().unionAll(every))).toEqual([1, 2, 3, 4, 4]);
    });

    it('makes one group of each value', async () => {
      const groups = () =>
        root
          .from({ y: 'r' })
          .groupBy(({ y }: any) => y.own)
          .select(({ y }: any) => ({ own: y.own }));

      expect(await values(fours().unionAll(groups))).toEqual([1, 2, 3, 4, 4]);
    });

    it('finds the least', async () => {
      const least = () =>
        root
          .from({ y: 'r' })
          .orderBy(({ y }: any) => y.own)
          .select(({ y }: any) => ({ own: y.own }))
          .limit(3);

      expect(await values(fours().unionAll(least))).toEqual([1, 2, 2, 4]);
    });
  });

  it('looks a key up in the rows of a query with a name, and asks for a range of them in another query', async () => {
    const named = db.cte('made', (d: any) => d.from({ t: 'db' }).select(({ t }: any) => ({ id: t.id, num: coalesce(t.num, 0) })));
    const fourth = named
      .from({ m: 'made' })
      .where(({ m }: any) => m.id.eq(4))
      .orderBy(({ m }: any) => m.id)
      .select(({ m }: any) => ({ x: m.num }))
      .limit(1);
    const found = named
      .from({ b: 'db' })
      .leftJoin({ f: fourth }, ({ b, f }: any) => f.x.eq(b.num))
      .where(({ f }: any) => f.x.eq(1))
      .select(({ b }: any) => ({ id: b.id }));
    const later = named
      .from({ m: 'made' })
      .where(({ m }: any) => m.id.gt(2))
      .select(({ m }: any) => ({ id: m.id }));
    const rows = await named
      .from({ u: 'db' })
      .where(() => not(exists(found)))
      .select(({ u }: any) => ({ id: u.id }))
      .unionAll(() =>
        named
          .from({ u: 'db' })
          .where(() => not(exists(later)))
          .select(({ u }: any) => ({ id: u.id })),
      )
      .orderBy((r: any) => r.id)
      .rows();

    // Nothing has the num of 4 and is 1 at once, and some id is above 2: every row of the first part, none of the second.
    expect(rows).toEqual([1, 2, 3, 4, 5, 6].map((id) => ({ id })));
  });

  it('reads a query with a name through another one, from two queries put together', async () => {
    const columns = (t: any, own = t.own) => ({ id: t.id, num: t.num, own });
    const root = db
      .cte('some', (d: any) =>
        d
          .from({ b: 'db' })
          .select(({ b }: any) => columns(b))
          .except((e: any) => e.from({ a: 'da' }).select(({ a }: any) => columns(a))),
      )
      .cte('linked', (d: any) =>
        d
          .from({ s: 'some' })
          .innerJoin({ t: 'some' }, ({ s, t }: any) => t.num.eq(s.id))
          .select(({ s, t }: any) => columns(s, t.own)),
      );
    const beside = root
      .from({
        k: root
          .from({ l: 'linked' })
          .where(({ l }: any) => l.id.eq(2))
          .select(({ l }: any) => ({ x: coalesce(l.num, 2) })),
      })
      .leftJoin({ b: 'db' }, ({ k, b }: any) => k.x.eq(b.num))
      .select((_: unknown, fn: any) => ({ n: fn.count() }))
      .asValue();
    const rows = await root
      .from({ u: 'some' })
      .where(() => beside.gt(1))
      .select(({ u }: any) => ({ id: u.id, x: u.num }))
      .except(() =>
        root
          .from({ u: 'linked' })
          .where(({ u }: any) =>
            not(
              coalesce(u.num, 1).in(
                root
                  .from({ s: 'some' })
                  .rightJoin(
                    { l: root.from({ l2: 'linked' }).select(({ l2 }: any) => ({ x: coalesce(u.num, 0), k: l2.id })) },
                    ({ s, l }: any) => l.x.eq(s.num),
                  )
                  .where(({ l }: any) => l.x.eq(2))
                  .select(({ s }: any) => ({ x: s.num })),
              ),
            ),
          )
          .select(({ u }: any) => ({ id: u.id, x: u.num })),
      )
      .orderBy((r: any) => r.id)
      .rows();

    // `linked` has 1, 2 (three times) and 3; 1 is not in the list of twos.
    expect(rows).toEqual([
      { id: 2, x: 2 },
      { id: 3, x: 2 },
      { id: 4, x: null },
      { id: 5, x: 2 },
      { id: 6, x: 1 },
    ]);
  });

  it('takes queries put together for a list in the sql of the app', async () => {
    const one = () =>
      db
        .from({ a: 'ou' })
        .where(({ a }: any) => a.id.eq(1))
        .select(({ a }: any) => ({ x: a.id }));
    const none = () =>
      db
        .from({ b: 'ob' })
        .where(({ b }: any) => b.id.gt(100))
        .select(({ b }: any) => ({ x: b.id }));
    const rows = await db
      .from({ u: 'ou' })
      .where(({ u }: any) => sql`${u.id} in ${one().except(none)}`)
      .select(({ u }: any) => ({ id: u.id }))
      .rows();

    expect(rows).toEqual([{ id: 1 }]);
  });

  /** The query as it is, under a name, under one that another reads twice, and as the start of a recursion that finds nothing more. */
  const forms: Record<string, (query: () => any) => () => any> = {
    'as it is': (query) => query,
    'under a name': (query) => () =>
      db
        .cte('named', query)
        .from({ n: 'named' })
        .select(({ n }: any) => ({ x: n.x })),
    'under a name read by another': (query) => () =>
      db
        .cte('named', query)
        .cte('all', (d: any) => d.from('named').unionAll((e: any) => e.from('named')))
        .from('all'),
    'in a recursion': (query) => () =>
      db
        .recursiveCte('named', { start: query, next: (d: any) => d.from({ n: 'named' }).select(({ n }: any) => ({ x: n.x })) })
        .from('named'),
  };

  it.each(Object.keys(lists).flatMap((name) => Object.keys(forms).map((form) => [name, form] as const)))(
    'answers the same for %s wherever it is asked, %s',
    async (name, form) => {
      const [plain, values] = lists[name]!;
      const query = forms[form]!(plain);
      const among = (of: any) =>
        read(query())
          .where(({ q }: any) => q.x.eq(of))
          .select(({ q }: any) => ({ x: q.x }));
      const has = (value: Value) => values.some((one) => one !== null && one === value);
      const conditions: [string, (u: any) => any, (n: Value) => boolean | null][] = [
        ['in()', (u) => u.n.in(query()), (n) => isIn(n, values)],
        ['not(in())', (u) => not(u.n.in(query())), (n) => negated(isIn(n, values))],
        ['exists()', (u) => exists(among(u.n)), has],
        ['not(exists())', (u) => not(exists(among(u.n))), (n) => !has(n)],
      ];
      const got: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};

      for (const [label, condition, holds] of conditions) {
        const chosen = OU.filter(({ n }) => holds(n) === true).map(({ id }) => id);
        const matched = OU.map(({ id, n }) => (holds(n) === true ? id : null));
        const joined = (from: any) =>
          from
            .orderBy(({ u }: any) => u.id)
            .select(({ j }: any) => ({ id: j.id }))
            .rows();
        const on = ({ u, j }: any) => and(j.id.eq(u.id), condition(u));

        got[`${label} in where()`] = await db
          .from({ u: 'ou' })
          .where(({ u }: any) => condition(u))
          .orderBy(({ u }: any) => u.id)
          .select(({ u }: any) => ({ id: u.id }))
          .rows();
        expected[`${label} in where()`] = chosen.map((id) => ({ id }));
        got[`${label} in a left join`] = await joined(db.from({ u: 'ou' }).leftJoin({ j: 'ob' }, on));
        got[`${label} in a right join`] = await joined(db.from({ j: 'ob' }).rightJoin({ u: 'ou' }, on));
        expected[`${label} in a left join`] = expected[`${label} in a right join`] = matched.map((id) => ({ id }));
        got[`${label} in an inner join`] = await joined(db.from({ u: 'ou' }).innerJoin({ j: 'ob' }, on));
        expected[`${label} in an inner join`] = chosen.map((id) => ({ id }));
      }

      // The query itself on the side of a join that may have no row.
      got.joined = await db
        .from({ u: 'ou' })
        .leftJoin({ s: query() }, ({ u, s }: any) => s.x.eq(u.n))
        .where(({ s }: any) => s.x.isNull())
        .orderBy(({ u }: any) => u.id)
        .select(({ u }: any) => ({ id: u.id }))
        .rows();
      expected.joined = OU.filter(({ n }) => !has(n)).map(({ id }) => ({ id }));

      expect(got).toEqual(expected);
    },
  );
});
