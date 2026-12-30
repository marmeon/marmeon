import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { written, type WrittenTables } from './__fixtures__/written.ts';
import { and, coalesce, exists, nodeOf, not, or, sql } from './builder.ts';
import { constant, countOf, databaseOf, has } from './index.ts';
import { rowOf, truth, type Row } from './effective.ts';
import {
  allOf,
  combined,
  aggregate,
  alive,
  coalesce as coalesceNode,
  column,
  compare,
  cteNode,
  cteSource,
  derived,
  exists as existsNode,
  inQuery,
  join,
  logic,
  nullCheck,
  output,
  param,
  relatedSource,
  relation,
  select,
  selfNode,
  source,
  sqlPiece,
  type ExpressionNode,
  type SelectNode,
  type Source,
} from './nodes.ts';

/** The limit of a test over thousands of conditions: on a busy server they take longer than the usual one. */
const MANY = 30_000;

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

/** The same numbers in every run (mulberry32). */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed;

  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

const COMPARISONS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'];

/** The nodes under names: all of them, some, twice, in a query that reads another one, and as a tree. */
const named = (db: any) =>
  db
    .cte('every', (d: any) => d.from('written_nodes'))
    .cte('few', (d: any) => d.from('every').where((n: any) => n.id.gt(1)))
    .cte('none', (d: any) => d.from('few').where((n: any) => n.id.in([])))
    .cte('first', (d: any) =>
      d
        .from('written_nodes')
        .orderBy((n: any) => n.id)
        .limit(1),
    )
    .cte('put', (d: any) => d.from('few').union((other: any) => other.from('first')))
    .recursiveCte('tree', {
      start: (d: any) => d.from('first'),
      next: (d: any) =>
        d
          .from({ t: 'tree' })
          .innerJoin({ n: 'every' }, ({ t, n }: any) => n.parent_id.eq(t.id))
          .select(({ n }: any) => ({ id: n.id, parent_id: n.parent_id, label: n.label, total: n.total })),
    });
const NAMES = ['every', 'few', 'none', 'first', 'put', 'tree'];

/**
 * Conditions of every form over the row `t`, some of them about nothing. `db` is the builder without its types, and `names` the queries with a
 * name that it knows.
 */
function conditions(db: any, below: (count: number) => number, names: readonly string[] = []) {
  const pick = <T>(...from: (() => T)[]): T => from[below(from.length)]!();
  const compared = () => COMPARISONS[below(COMPARISONS.length)]!;
  const number = (t: any): any =>
    pick(
      () => t.id,
      () => t.prev,
      () => coalesce(t.prev, 1),
      () => coalesce(t.prev, t.id),
      () => constant(below(3)),
    );
  /** Two values of the app of one kind, compared with each other. */
  const constants = (): any => {
    const value = pick<() => string | number | Date>(
      () => () => below(3),
      () => () => ['a', 'b'][below(2)]!,
      () => () => new Date(Date.UTC(2020 + below(2), 0, 1)),
    );

    return constant(value())[compared() as 'eq'](constant(value()));
  };
  const boolean = (t: any, deep: number): any =>
    pick(
      () => t.active,
      () => coalesce(t.active, true),
      () => condition(t, deep - 1),
    );
  /** A query that finds nothing whatever the tables hold, by the schema: the key is never NULL. */
  const absent = (deep: number) =>
    db
      .from({ [`e${deep}`]: 'written_nodes' })
      .where((view: any) => view[`e${deep}`].id.isNull())
      .select((view: any) => ({ x: view[`e${deep}`].id }));
  /** One query, or several put together in one of the four ways. */
  const query = (t: any, deep: number): any =>
    pick(
      () => single(t, deep),
      () => single(t, deep),
      () => single(t, deep).except(() => absent(deep)),
      () => {
        let whole = single(t, deep);

        for (let more = 1 + below(2); more > 0; more--)
          whole = whole[
            pick(
              () => 'union',
              () => 'unionAll',
              () => 'intersect',
              () => 'except',
            )
          ](() => single(t, deep));

        return pick(
          () => whole,
          () => whole.limit(below(2)),
          () => whole.limit(5).offset(below(2)),
          () => db.from({ [`w${deep}`]: whole }).select((view: any) => ({ x: view[`w${deep}`].x })),
        );
      },
    );
  const single = (t: any, deep: number): any => {
    const name = names.length ? names[below(names.length)]! : undefined;
    const from = db.from({ [`n${deep}`]: name ?? 'written_nodes' });
    const own = (view: any) => view[`n${deep}`];
    const joined = () => (view: any) => view[`m${deep}`];
    const on = (view: any) => own(view).id.eq(view[`m${deep}`].id);
    const chosen = pick(
      () => from,
      // A condition on what is joined, which can leave the row out.
      () =>
        from.leftJoin({ [`m${deep}`]: 'written_nodes' }, on).where((view: any) => {
          const other = joined()(view);

          return condition({ ...columns(other), id: other.id }, deep - 1);
        }),
      () => from.fullJoin({ [`m${deep}`]: 'written_nodes' }, (view: any) => own(view).id.eq(view[`m${deep}`].id)),
      () => from.where((view: any) => own(view).id.eq(t.id)),
      () =>
        from.where((view: any) =>
          condition({ ...columns(own(view)), id: own(view).id, ...(name && { relates: relationOf(t) }) }, deep - 1),
        ),
      () => from.where((view: any) => or(own(view).id.eq(t.id), condition(t, deep - 1))),
      () =>
        from[
          pick(
            () => 'innerJoin',
            () => 'leftJoin',
            () => 'rightJoin',
          )
        ]({ [`m${deep}`]: 'written_nodes' }, (view: any) =>
          pick(
            () => own(view).id.eq(view[`m${deep}`].id),
            () => view[`m${deep}`].id.eq(t.id),
          ),
        ),
    );
    const selected = pick(
      () => chosen.select((view: any) => ({ x: own(view).id })),
      () => chosen.select((view: any) => ({ x: coalesce(own(view).id, 0) })),
      () => chosen.groupBy((view: any) => own(view).id).select((view: any, fn: any) => ({ x: fn.max(own(view).id) })),
      () => chosen.select((_: any, fn: any) => ({ x: fn.count() })),
      () => chosen.having((_: any, fn: any) => fn.count().gt(below(2))).select((_: any, fn: any) => ({ x: fn.count() })),
      () => chosen.groupBy((view: any) => own(view).id).select((view: any) => ({ x: own(view).id })),
      () => chosen.select(() => ({ x: t.id })),
      () => chosen.select(() => ({ x: constant(1) })),
    );

    return pick(
      () => selected,
      () => selected.limit(below(2)),
      () => selected.limit(5).offset(below(2)),
    );
  };
  /** What stands in for the columns a node has not, and a relation it has: its source, and the name. */
  const columns = (n: any) => ({
    prev: n.parent_id,
    active: n.parent_id.isNull(),
    name: n.label,
    relates: [n, pick(...['children', 'parent', 'pairs', 'written'].map((name) => () => name))],
  });
  const relationOf = (t: any): [source: any, name: string] =>
    Array.isArray(t.relates)
      ? t.relates
      : [
          t,
          pick(
            () => 'links',
            () => 'pairs',
            () => 'written_nodes',
          ),
        ];
  /** `has()` or `countOf()`, with a filter on the related row, on the one it is asked for, on both or on neither. */
  const related = (ask: any, t: any, deep: number): any => {
    const [source, given] = relationOf(t);
    // Only a list is counted.
    const name = ask === countOf && given === 'parent' ? 'children' : given;
    const filter = pick<any>(
      () => undefined,
      () => (of: any) => of.where((r: any) => r.id.in([])),
      () => (of: any) => of.where((r: any) => r.id.isNull()),
      () => (of: any) => of.where((r: any) => r.id[compared()](below(4))),
      () => (of: any) => of.where((r: any) => r.id[compared()](t.id)),
      () => (of: any) => of.where(() => condition(t, deep - 1)),
      () => (of: any) => of.where(() => not(condition(t, deep - 1))),
    );

    return ask(source, name, filter);
  };
  const condition = (t: any, deep: number): any => {
    const flat = [
      constants,
      () => number(t)[compared()](number(t)),
      () => number(t)[compared()](below(4)),
      () =>
        number(t)[
          pick(
            () => 'in',
            () => 'notIn',
          )
        ](Array.from({ length: below(3) }, () => below(4))),
      () =>
        t.name.contains(
          pick(
            () => '',
            () => 'a',
          ),
        ),
      () =>
        number(t)[
          pick(
            () => 'isNull',
            () => 'isNotNull',
          )
        ](),
      () => t.active,
      () => sql<boolean>`1 = ${sql`${below(2)}`}`,
      () =>
        constant(
          pick<boolean>(
            () => true,
            () => false,
          ),
        ),
    ];

    if (deep <= 0) return pick(...flat);

    return pick(
      ...flat,
      () => not(condition(t, deep - 1)),
      () => not(condition(t, deep - 1)),
      // The app's SQL around conditions, and conditions compared with each other: constant ones among them.
      () => sql<boolean>`${condition(t, deep - 1)}`,
      () => sql<boolean>`not ${condition(t, deep - 1)}`,
      () => sql<boolean>`${condition(t, deep - 1)} or ${condition(t, deep - 1)}`,
      () => condition(t, deep - 1)[compared()](condition(t, deep - 1)),
      () => and(condition(t, deep - 1), condition(t, deep - 1)),
      // Negated, beside a part that names no column: what a negation that only turns the answer round gets wrong.
      () =>
        not(
          and(
            condition(t, deep - 1),
            pick<any>(
              () => sql<boolean>`1 = ${sql`${below(2)}`}`,
              () =>
                exists(
                  db
                    .from({ [`u${deep}`]: 'written_nodes' })
                    .where((view: any) => view[`u${deep}`].id.gt(below(5)))
                    .select((view: any) => ({ x: view[`u${deep}`].id })),
                ),
            ),
          ),
        ),
      () => or(condition(t, deep - 1), condition(t, deep - 1)),
      () =>
        coalesce(
          condition(t, deep - 1),
          pick<any>(
            () => true,
            () => false,
            () => condition(t, deep - 1),
          ),
        ),
      () => boolean(t, deep)[compared()](below(2) === 0),
      () =>
        boolean(t, deep)[
          pick(
            () => 'in',
            () => 'notIn',
          )
        ](
          pick(
            () => [true],
            () => [false],
            () => [true, false],
          ),
        ),
      () =>
        condition(t, deep - 1)[
          pick(
            () => 'isNull',
            () => 'isNotNull',
          )
        ](),
      () => exists(query(t, deep)),
      () => not(exists(query(t, deep))),
      () => t.id.in(query(t, deep)),
      () => coalesce(t.id, 0).in(query(t, deep)),
      () => related(has, t, deep),
      () => not(related(has, t, deep)),
      () => related(countOf, t, deep)[compared()](below(3)),
      () => sql<boolean>`${related(countOf, t, deep)} = ${below(2)}`,
      () => number(t)[compared()](related(countOf, t, deep)),
      () =>
        related(countOf, t, deep)[
          pick(
            () => 'isNull',
            () => 'isNotNull',
          )
        ](),
      () => number(t).in(query(t, deep)),
    );
  };

  return condition;
}

describe.each(drivers)('what a condition is said to hold for, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await written(driver, 'effective'));
  });
  afterAll(() => close());

  it.each([
    ['whatever the tables hold', false],
    ['also of queries with a name', true],
  ])('is so, for every row and for none, %s', { timeout: MANY }, async (_, reading) => {
    const db: any = databaseOf<WrittenTables>(connections);
    const root = reading ? named(db) : db;
    const said = { every: 0, none: 0, some: 0, unknown: 0 };
    const checked: { build: (t: any) => any; holds: 'every' | 'none' }[] = [];
    const hanging: ((t: any) => any)[] = [];

    // The callback of a query gets columns of its source, so the tree is read from inside one and built anew from the same numbers.
    for (let seed = 1; seed <= 5000; seed++) {
      const build = (t: any) => conditions(root, numbersFrom(seed), reading ? NAMES : [])(t, 3);
      let holds: ReturnType<typeof truth> | undefined;

      db.from('written').where((t: any) => {
        const built = build(t);
        const id = nodeOf(t.id);

        if (id?.kind !== 'column') throw new Error('no column');
        holds = truth(nodeOf(built)!, rowOf(connections.metadata(), 'written', id.source));

        return built;
      });
      said[holds!]++;
      if (holds === 'every' || holds === 'none') checked.push({ build, holds });
      if (holds === 'some') hanging.push(build);
    }

    // What is said to hang on the row names a column of it in the text that is sent.
    const quote = driver === 'mysql' ? '`' : '"';
    const row = `${quote}written${quote}.${quote}`;
    let written_ = 0;

    for (const build of driver === 'sqlite' ? hanging : hanging.slice(0, 300)) {
      const query = db
        .from('written')
        .where(build)
        .select(() => ({ x: sql`1` }));
      let text: string;

      try {
        text = await textOf(connections, query);
      } catch (error) {
        if (error instanceof TypeError) continue;
        throw error;
      }

      written_++;
      if (!text.includes(row)) expect.fail(`said some, and no column of the row is written: ${text}`);
    }

    expect(written_).toBeGreaterThan((driver === 'sqlite' ? hanging.length : 300) * 0.5);

    // Each answer is given often enough to mean something.
    for (const [answer, times] of Object.entries(said)) expect(times, answer).toBeGreaterThan(300);
    const people = [
      { id: 1, name: 'a', prev: 1, active: true },
      { id: 2, name: 'b', prev: null, active: false },
      { id: 3, name: 'ab', prev: 3, active: null },
      { id: 4, name: '', prev: 0, active: null },
    ];
    const nodes = [
      { id: 1, label: 'a', parent_id: null },
      { id: 3, label: '', parent_id: 1 },
      { id: 4, label: 'c', parent_id: 3 },
    ];

    await db.deleteFrom('written').all().run();
    await db.insertInto('written').values(people).run();
    let ran = 0;

    for (const present of [[], nodes.slice(0, 1), nodes]) {
      await db.deleteFrom('written_nodes').all().run();
      await db.insertInto('written_nodes').values(present).run();
      await db.deleteFrom('written_links').all().run();
      await db
        .insertInto('written_links')
        .values(present.map(({ id }) => ({ written_id: id === 4 ? null : id, label: 'a' })))
        .run();
      // Those of the nodes before went with them.
      await db
        .insertInto('written_pairs')
        .values(present.map(({ id }) => ({ written_id: 5 - id, node_id: id })))
        .run();
      for (const { build, holds } of driver === 'sqlite' ? checked : checked.slice(0, 300)) {
        const query = db
          .from('written')
          .where(build)
          .select((t: any) => ({ id: t.id }));
        let rows: unknown[];

        try {
          rows = await query.rows();
        } catch (error) {
          // Some of the forms are refused, for reasons of their own.
          if (error instanceof TypeError) continue;
          throw error;
        }

        ran++;
        if (rows.length !== (holds === 'every' ? 4 : 0)) {
          expect.fail(
            `said ${holds}, found ${rows.length} rows with ${present.length} nodes: ${await textOf(connections, query)}`,
          );
        }
      }
    }

    // Most of them run.
    expect(ran).toBeGreaterThan((driver === 'sqlite' ? checked.length : 300) * 3 * 0.75);
  });
});

it('knows that a row is alive of the row itself alone', () => {
  const [of, other] = [source('t', 't', false), source('t', 'u', true)];
  const row = (softDeletes?: boolean): Row => ({
    source: of,
    nullable: () => true,
    ...(softDeletes === undefined ? {} : { softDeletes }),
  });
  const id = compare('eq', column(of, 'id'), param(1));

  expect(truth(alive(of), row(true))).toBe('some');
  expect(truth(alive(of), row(false))).toBe('every');
  expect(truth(alive(of), row())).toBe('unknown');
  expect(truth(alive(other), row(true))).toBe('unknown');
  expect(truth(logic('and', [alive(of), id]), row(false))).toBe('some');
  expect(truth(logic('or', [alive(of), id]), row(false))).toBe('every');
  // Named in a query inside another one, it is of the row outside: whether the inner one finds a row then hangs on that row.
  const elsewhere = existsNode(select({ from: source('t', 'v', true) }));

  const inner = existsNode(select({ from: other, where: logic('or', [alive(of), elsewhere]) }));

  expect(truth(compare('lt', inner, param(1)), row(true))).toBe('some');
  // Of the rows of another query it says nothing about this one.
  expect(truth(existsNode(select({ from: other, where: alive(other) })), row(true))).toBe(
    truth(existsNode(select({ from: other })), row(true)),
  );
});

it('says of a query with a name that it never hangs on the row, whatever is in it', () => {
  const written = source('t', 't', false);
  const row: Row = { source: written, nullable: () => false };
  const leaking = select({
    from: source('n', 'n', false),
    where: compare('eq', column(written, 'id'), param(1)),
    columns: [output('x', column(source('n', 'n', false), 'id'))],
  });
  const self = selfNode('tree');
  const found = (from: Source) => truth(existsNode(select({ from })), row);

  // Read on the spot it hangs on the row. A query with a name sees no row around it, and is refused where it is written.
  expect(found(derived(leaking, 'd'))).toBe('some');
  expect(found(cteSource(cteNode('d', leaking), 'd'))).toBe('unknown');
  expect(found(cteSource(self, 'd'))).toBe('unknown');
});

/**
 * The judge of a write beside itself: a condition on queries put together must not be allowed where the same condition, written without
 * a set operator, is refused. `union` is `or`, `intersect` is `and`, and `except` is `and not`.
 */
describe('what a condition on queries put together is said to hold for', () => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await written('sqlite', 'effective-wholes'));
    const db: any = databaseOf<WrittenTables>(connections);

    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await db.insertInto('written').values({ name }).run();
    for (const parent_id of [null, 1, 1, 2, 2, 3]) await db.insertInto('written_nodes').values({ parent_id, label: 'x' }).run();
  });
  afterAll(() => close());

  it('takes a having() over queries read like a table for what may leave a row out', () => {
    const db: any = databaseOf<WrittenTables>(connections);
    let holds: string | undefined;

    db.from('written').where((t: any) => {
      const ids = () => db.from({ a: 'written' }).select(({ a }: any) => ({ x: a.id }));
      const condition = t.id.in(
        db
          .from({ q: ids().unionAll(ids) })
          .groupBy(({ q }: any) => q.x)
          .having((_: unknown, fn: any) => fn.count().gt(2))
          .select(({ q }: any) => ({ x: q.x })),
      );
      const id = nodeOf(t.id);

      if (id?.kind !== 'column') throw new Error('no column');
      holds = truth(nodeOf(condition)!, rowOf(connections.metadata(), 'written', id.source));

      return condition;
    });

    expect(holds).toBe('some');
  });

  /** How often the judge asks the schema while it judges `make`, which it has to do without asking again at every level. */
  const asked = (make: (db: any, row: any) => any): number => {
    const db: any = databaseOf<WrittenTables>(connections);
    let count = 0;
    const counting = (row: Row): Row => ({
      ...row,
      nullable: (column) => (count++, row.nullable(column)),
      related: (table, of) => (count++, counting(row.related!(table, of))),
    });

    db.from('written').where((t: any) => {
      const condition = make(db, t);
      const id = nodeOf(t.id);

      if (id?.kind !== 'column') throw new Error('no column');
      truth(nodeOf(condition)!, counting(rowOf(connections.metadata(), 'written', id.source)));

      return condition;
    });

    return count;
  };

  /** A query with a left join, whose rows the `where()` of its reader is judged with. */
  const linked = (db: any, o: string, l: string) =>
    db.from({ [o]: 'written' }).leftJoin({ [l]: 'written_links' }, (v: any) => v[l].written_id.eq(v[o].id));

  const nested: Record<string, (condition: any) => any> = {
    'as it stands': (c) => c,
    'under not()': (c) => not(c),
    'isNotNull()': (c) => c.isNotNull(),
    '= true': (c) => c.eq(true),
    'in coalesce()': (c) => coalesce(c, false),
  };

  it.each(Object.keys(nested))('judges in() over left joins, %s at every level, with work that grows with the depth', (form) => {
    const work = (depth: number): number =>
      asked((db, t) => {
        const level = (k: number, v: any): any => {
          // Nobody can tell what SQL holds for, so every level is gone through.
          if (!k) return and(sql<boolean>`1 = 1`, v.id.eq(v.id));
          const [o, l, q] = [`o${k}`, `l${k}`, `q${k}`];
          const inner = linked(db, o, l)
            .where((x: any) => level(k - 1, x[o]))
            .select((x: any) => ({ id: x[o].id }));
          const read = db
            .from({ [q]: inner })
            .where((x: any) => x[q].id.isNotNull())
            .select((x: any) => ({ id: x[q].id }));

          return nested[form]!(v.id.in(read));
        };

        return level(depth, t);
      });

    expect(work(12)).toBeLessThan(work(6) * 4 + 100);
    expect(work(40)).toBeLessThan(500);
  });

  it.each(['alone', 'left-joined'])('judges in() over a union() that is read %s at every level with bounded work', (form) => {
    const work = (depth: number): number =>
      asked((db, t) => {
        const level = (k: number, v: any): any => {
          if (!k) return and(sql<boolean>`1 = 1`, v.id.eq(v.id));
          const [o, p, l, q] = [`o${k}`, `p${k}`, `l${k}`, `q${k}`];
          const side = (name: string) => db.from({ [name]: 'written' }).select((x: any) => ({ id: x[name].id }));
          let read = db.from({ [q]: side(o).union(() => side(p)) });

          if (form === 'left-joined') read = read.leftJoin({ [l]: 'written_links' }, (x: any) => x[l].written_id.eq(x[q].id));

          return v.id.in(read.where((x: any) => level(k - 1, x[q])).select((x: any) => ({ id: x[q].id })));
        };

        return level(depth, t);
      });

    expect(work(12)).toBeLessThan(1000);
    expect(work(24)).toBeLessThan(1000);
  });

  it('judges a chain of named queries, each reading the one before twice, with work that grows with its length', () => {
    const work = (length: number): number =>
      asked((db, t) => {
        let chain = db.cte('c0', (d: any) =>
          d
            .from({ o0: 'written' })
            .where(({ o0 }: any) => o0.prev.isNotNull())
            .select(({ o0 }: any) => ({ id: o0.id })),
        );

        for (let at = 1; at <= length; at++)
          chain = chain.cte(`c${at}`, (d: any) => {
            const before = (x: any, time: number) =>
              x[`o${at}`].id.in(
                d
                  .from({ [`s${at}_${time}`]: `c${at - 1}` })
                  .where((y: any) => y[`s${at}_${time}`].id.gt(time))
                  .select((y: any) => ({ id: y[`s${at}_${time}`].id })),
              );

            return linked(d, `o${at}`, `l${at}`)
              .where((x: any) => and(before(x, 0), before(x, 1)))
              .select((x: any) => ({ id: x[`o${at}`].id }));
          });

        return t.id.in(
          chain
            .from({ z: `c${length}` })
            .where(({ z }: any) => z.id.gt(0))
            .select(({ z }: any) => ({ id: z.id })),
        );
      });

    expect(work(12)).toBeLessThan(work(6) * 4 + 100);
    expect(work(40)).toBeLessThan(500);
  });

  it('judges named queries that each join the one before and ask it in() with bounded work', () => {
    const work = (length: number): number =>
      asked((db, t) => {
        let chain = db.cte('c0', (d: any) => d.from({ o: 'written' }).select(({ o }: any) => ({ id: o.id })));

        for (let at = 1; at <= length; at++)
          chain = chain.cte(`c${at}`, (d: any) => {
            const before = () => d.from({ [`s${at}`]: `c${at - 1}` }).select((y: any) => ({ id: y[`s${at}`].id }));

            return d
              .from({ [`a${at}`]: `c${at - 1}` })
              .leftJoin({ [`b${at}`]: `c${at - 1}` }, (x: any) => x[`a${at}`].id.eq(x[`b${at}`].id))
              .where((x: any) => x[`a${at}`].id.in(before()))
              .select((x: any) => ({ id: x[`a${at}`].id }))
              .distinct();
          });

        return t.id.in(chain.from({ z: `c${length}` }).select(({ z }: any) => ({ id: z.id })));
      });

    expect(work(14)).toBeLessThan(3000);
    expect(work(40)).toBeLessThan(20_000);
  });

  // Every node it writes is frozen, so this counts what is written to judge the condition.
  it('writes the sides of named unions only as far as it judges them', () => {
    const work = (length: number): number => {
      const db: any = databaseOf<WrittenTables>(connections);
      let chain = db.cte('u0', (d: any) => d.from({ o: 'written' }).select(({ o }: any) => ({ id: o.id })));
      let count = 0;

      for (let at = 1; at <= length; at++)
        chain = chain.cte(`u${at}`, (d: any) => {
          const before = (name: string) => d.from({ [name]: `u${at - 1}` }).select((x: any) => ({ id: x[name].id }));

          return before(`p${at}`).union(() => before(`q${at}`));
        });
      db.from('written').where((t: any) => {
        const condition = t.id.in(
          chain
            .from({ q: `u${length}` })
            .leftJoin({ l: 'written_links' }, ({ q, l }: any) => l.written_id.eq(q.id))
            .where(({ q }: any) => q.id.isNotNull())
            .select(({ q }: any) => ({ id: q.id })),
        );
        const id = nodeOf(t.id);

        if (id?.kind !== 'column') throw new Error('no column');
        const frozen = vi.spyOn(Object, 'freeze');

        truth(nodeOf(condition)!, rowOf(connections.metadata(), 'written', id.source));
        count = frozen.mock.calls.length;
        frozen.mockRestore();

        return condition;
      });

      return count;
    };

    expect(work(16)).toBeLessThan(work(8) * 4);
    expect(work(40)).toBeLessThan(100_000);
  });

  it(
    'is never looser than of the same condition written without them, and finds no row where it says none',
    { timeout: MANY },
    async () => {
      const db: any = databaseOf<WrittenTables>(connections);
      const allowed = (holds: string) => holds === 'some' || holds === 'none';
      let alias = 0;

      /** A query of one column, and the same as "it has a row whose value `p` holds for". */
      interface Set_ {
        readonly name: string;
        readonly query: () => any;
        readonly holds: (p: (x: any) => any) => any;
      }
      const table = (name: string, of: string, where: ((v: any) => any) | undefined, x: (v: any) => any): Set_ => {
        const make = (p?: (x: any) => any) => {
          const a = `a${alias++}`;
          let query = db.from({ [a]: of });

          if (where) query = query.where((v: any) => where(v[a]));
          if (p) query = query.where((v: any) => p(x(v[a])));

          return query.select((v: any) => ({ x: x(v[a]) }));
        };

        return { name, query: () => make(), holds: (p) => exists(make(p)) };
      };
      const looser: string[] = [];
      let judged = 0;
      const wrong: string[] = [];

      for (let seed = 1; seed <= 6000; seed++) {
        const below = numbersFrom(seed);
        const found: { name: string; whole?: string; plain?: string } = { name: '' };

        const judgedQuery = db.from('written').where((t: any) => {
          const leaves: (() => Set_)[] = [
            () =>
              table(
                'nodes',
                'written_nodes',
                (n) => n.id.gt(0),
                (n) => n.id,
              ),
            () =>
              table(
                'nodes of the row',
                'written_nodes',
                (n) => n.parent_id.eq(t.id),
                (n) => n.id,
              ),
            () => table('the row', 'written_nodes', undefined, () => t.id),
            () => table('five', 'written_nodes', undefined, () => constant(5)),
            () => table('every id', 'written', undefined, (w) => w.id),
            () =>
              table(
                'none',
                'written_nodes',
                (n) => n.id.in([]),
                (n) => n.id,
              ),
          ];
          const build = (deep: number): Set_ => {
            let set = leaves[below(leaves.length)]!();

            for (let more = deep > 0 ? 1 + below(2) : 0; more > 0; more--) {
              const left = set;
              const right = below(3) === 0 ? build(deep - 1) : leaves[below(leaves.length)]!();
              const operator = (['union', 'unionAll', 'intersect', 'except'] as const)[below(4)]!;

              set = {
                name: `(${left.name} ${operator} ${right.name})`,
                query: () => left.query()[operator](() => right.query()),
                holds: operator.startsWith('union')
                  ? (p) => or(left.holds(p), right.holds(p))
                  : operator === 'intersect'
                    ? (p) =>
                        left.holds((x) =>
                          and(
                            p(x),
                            right.holds((y) => y.eq(x)),
                          ),
                        )
                    : (p) => left.holds((x) => and(p(x), not(right.holds((y) => y.eq(x))))),
              };
              const wrap = below(6);
              const inner = set;

              if (wrap === 0)
                set = {
                  ...inner,
                  query: () =>
                    inner
                      .query()
                      .orderBy((q: any) => q.x)
                      .limit(9),
                };
              if (wrap === 1)
                set = {
                  ...inner,
                  query: () => {
                    const k = `d${alias++}`;

                    return db.from({ [k]: inner.query() }).select((q: any) => ({ x: q[k].x }));
                  },
                };
            }

            return set;
          };
          const set = build(2);
          const read = () => {
            const k = `k${alias++}`;

            return [k, db.from({ [k]: set.query() })] as const;
          };
          const any_ = (x: any) => or(x.isNotNull(), x.isNull());
          const form = below(5);
          let whole: any;
          let plain: any;

          if (form === 0) [whole, plain] = [exists(set.query()), set.holds(any_)];
          else if (form === 1) [whole, plain] = [not(exists(set.query())), not(set.holds(any_))];
          else if (form === 2) {
            const [k, query] = read();

            whole = exists(query.where((v: any) => v[k].x.eq(5)).select((v: any) => ({ x: v[k].x })));
            plain = set.holds((x) => x.eq(5));
          } else if (form === 3) {
            const [k, query] = read();

            whole = exists(query.where((v: any) => v[k].x.eq(t.id)).select((v: any) => ({ x: v[k].x })));
            plain = set.holds((x) => x.eq(t.id));
          } else {
            const [k, query] = read();

            whole = exists(
              query.innerJoin({ j: 'written_nodes' }, (v: any) => v.j.id.eq(v[k].x)).select((v: any) => ({ x: v[k].x })),
            );
            plain = set.holds((x) => {
              const j = `j${alias++}`;

              return exists(
                db
                  .from({ [j]: 'written_nodes' })
                  .where((v: any) => v[j].id.eq(x))
                  .select((v: any) => ({ x: v[j].id })),
              );
            });
          }

          const id = nodeOf(t.id);

          if (id?.kind !== 'column') throw new Error('no column');
          const row = () => rowOf(connections.metadata(), 'written', id.source);

          found.name = `${form} ${set.name}`;
          found.whole = truth(nodeOf(whole)!, row());
          found.plain = truth(nodeOf(plain)!, row());

          return whole;
        });

        if (allowed(found.whole!)) judged++;
        if (allowed(found.whole!) && !allowed(found.plain!)) looser.push(`${seed}: ${found.name}`);
        if (found.whole === 'none' && (await judgedQuery.rows()).length) wrong.push(`${seed}: ${found.name}`);
      }

      expect(judged).toBeGreaterThan(300);
      expect(looser).toEqual([]);
      expect(wrong).toEqual([]);
    },
  );
  it('is never looser for a query with a name than for the same on the spot', { timeout: MANY }, async () => {
    const db: any = databaseOf<WrittenTables>(connections);
    const allowed = (holds: string) => holds === 'some' || holds === 'none';

    /** What a condition reads, as each side has it: `mark` and `here` are computed. */
    interface Read {
      readonly id: any;
      readonly views: any;
      readonly name: any;
      readonly mark: () => any;
      readonly here: () => any;
    }
    const condition = (below: (count: number) => number, c: Read, deep: number): any => {
      if (deep > 0 && below(2)) {
        const one = () => condition(below, c, deep - 1);

        return [() => or(one(), one()), () => and(one(), one()), () => not(one())][below(3)]!();
      }

      const leaves: (() => any)[] = [
        () => c.id.isNotNull(),
        () => c.id.isNull(),
        () => c.id.eq(c.id),
        () => c.id.notIn([]),
        () => c.id.in([]),
        () => c.id.gt(below(4)),
        () => c.views.gte(below(2)),
        () => c.name.contains(below(2) ? 'a' : ''),
        () => c.name.eq(c.name),
        () => sql<boolean>`1 = 1`,
        () => constant(below(2) === 0),
        () => c.mark(),
        () => c.here(),
      ];

      return leaves[below(leaves.length)]!();
    };
    const spot = (o: any): Read => ({
      id: o.id,
      views: o.views,
      name: o.name,
      mark: () => constant('yes').eq(constant('yes')),
      here: () => o.id.isNotNull(),
    });
    const read = (q: any): Read => ({
      id: q.key,
      views: q.views,
      name: q.name,
      mark: () => q.mark.eq('yes'),
      here: () => q.here,
    });
    const body = (d: any) =>
      d
        .from({ o: 'written' })
        .select(({ o }: any) => ({ key: o.id, views: o.views, name: o.name, mark: constant('yes'), here: o.id.isNotNull() }));
    const looser: string[] = [];
    const wrong: string[] = [];
    let passed = 0;
    let refused = 0;
    const rows = (await db.from('written').rows()).length;

    for (let seed = 1; seed <= 3000; seed++) {
      const shape = seed % 6;
      const state = seed * 7919;
      const where = (of: (from: any) => Read) => (from: any) => condition(numbersFrom(state), of(from), 2);
      const own = () =>
        db
          .from({ o: 'written' })
          .where(({ o }: any) => where(spot)(o))
          .select(({ o }: any) => ({ id: o.id }));
      // Under an alias, the callback gets the columns by it.
      const reader = (query: any, at = (from: any) => from) =>
        query.where((from: any) => where(read)(at(from))).select((from: any) => ({ key: at(from).key }));
      const aliased = (from: any) => from.q;
      const named = () => {
        const root = db.cte('n', (d: any) => (shape === 1 ? body(d).union(body) : body(d)));

        if (shape === 2) return reader(root.cte('m', (d: any) => d.from('n')).from('m'));
        if (shape === 3) return reader(db.from({ q: body(db) }), aliased);
        if (shape === 4) return reader(root.from('n')).union(() => reader(root.from('n')));
        if (shape === 5) return reader(db.from({ q: root.from('n') }), aliased);

        return reader(root.from('n'));
      };
      let whole = '';
      let plain = '';
      const judged = db.from('written').where((t: any) => {
        const id = nodeOf(t.id);

        if (id?.kind !== 'column') throw new Error('no column');
        const row = () => rowOf(connections.metadata(), 'written', id.source);
        const built = t.id.in(named());

        whole = truth(nodeOf(built)!, row());
        plain = truth(nodeOf(t.id.in(shape === 4 ? own().union(own) : own()))!, row());

        return built;
      });
      const found = (await judged.rows()).length;

      if (allowed(whole)) passed++;
      else refused++;
      if (allowed(whole) && !allowed(plain)) looser.push(`${seed} (${shape}): ${whole} beside ${plain}`);
      if ((whole === 'none' && found) || (whole === 'every' && found !== rows)) wrong.push(`${seed} (${shape}): ${whole}`);
    }

    expect(looser.slice(0, 10)).toEqual([]);
    expect(wrong.slice(0, 10)).toEqual([]);
    expect(passed).toBeGreaterThan(500);
    expect(refused).toBeGreaterThan(500);
  });

  it(
    'lets through nothing that holds for every row, whatever lies between the condition and the table',
    { timeout: MANY },
    async () => {
      const db: any = databaseOf<WrittenTables>(connections);
      // No real filter below takes the first of them, however many are put together with and() and or().
      const stored = [
        { id: 1, n: 0 },
        { id: 2, n: 1 },
        { id: 3, n: 2 },
        { id: 4, n: 0 },
        { id: 5, n: 1 },
      ];

      await db.deleteFrom('written_alone').all().run();
      await db.insertInto('written_alone').values(stored).run();

      /** The conditions a column or a query can be chosen by: each leaves out the first row. */
      const REAL: ((o: any) => any)[] = [(o) => o.id.gt(1), (o) => o.id.gt(3), (o) => o.n.eq(1)];
      const C: ((o: any) => any)[] = [(o) => o.n, () => constant(7), () => constant(null)];
      /** The first is a real filter, the others never hold. */
      const FLAG: ((o: any) => any)[] = [(o) => o.id.gt(2), (o) => o.id.isNull(), (o) => o.id.in([])];

      /** One query of a body. `under` computes its columns over a derived table. */
      interface Side {
        readonly c: number;
        readonly flag: number;
        readonly where: number | undefined;
        readonly under: boolean;
        /** One group for each row, with a count and a largest value of it. */
        readonly grouped: boolean;
      }
      interface Body {
        readonly sides: readonly Side[];
        readonly operator?: 'union' | 'unionAll' | 'intersect' | 'except';
      }
      const NAMES_OF = ['key', 'n', 'c', 'flag', 'twin', 'count', 'top'] as const;
      const kept = (from: any) => Object.fromEntries(NAMES_OF.map((name) => [name, from[name]]));
      const side = (d: any, { c, flag, where, under, grouped }: Side) => {
        let query = d.from({
          o: under ? d.from({ p: 'written_alone' }).select(({ p }: any) => ({ id: p.id, n: p.n })) : 'written_alone',
        });

        if (where !== undefined) query = query.where(({ o }: any) => REAL[where]!(o));

        const columns = (o: any) => ({ key: o.id, n: o.n, c: C[c]!(o), flag: FLAG[flag]!(o), twin: o.id });

        return grouped
          ? query
              .groupBy(({ o }: any) => [o.id, o.n])
              .select(({ o }: any, fn: any) => ({ ...columns(o), count: fn.count(), top: fn.max(o.n) }))
          : query.select(({ o }: any) => ({ ...columns(o), count: constant(1), top: o.n }));
      };
      const body =
        ({ sides: [first, second], operator }: Body) =>
        (d: any) =>
          operator ? side(d, first!)[operator]((e: any) => side(e, second!)) : side(d, first!);
      const drawnBody = (below: (count: number) => number): Body => {
        const one = (): Side => ({
          c: below(3),
          flag: below(3),
          where: below(2) ? undefined : below(3),
          under: below(3) === 0,
          grouped: below(3) === 0,
        });
        const first = one();

        if (below(4) === 0) return { sides: [first] };
        const operator = (['union', 'unionAll', 'intersect', 'except'] as const)[below(4)]!;
        const second = one();

        return { sides: [first, second], operator };
      };
      const tree = (start: (d: any) => unknown) =>
        db.recursiveCte('tree', {
          start,
          next: (d: any) =>
            d
              .from({ t: 'tree' })
              .where(({ t }: any) => t.key.eq(0))
              .select(({ t }: any) => kept(t)),
          maxDepth: 2,
        });
      /** What is read, and the column that holds the depth of a tree. */
      const SHAPES: [(start: (d: any) => unknown) => any, (string | undefined)?, boolean?][] = [
        [(start) => db.cte('a', start).from('a')],
        [
          (start) =>
            db
              .cte('a', start)
              .cte('b', (d: any) => d.from({ y: 'a' }).select(({ y }: any) => kept(y)))
              .from('b'),
        ],
        [(start) => db.from({ q: start(db) }), undefined, true],
        [(start) => db.cte('b', (d: any) => d.from({ q: start(d) }).select(({ q }: any) => kept(q))).from('b')],
        [(start) => tree(start).from('tree'), 'depth'],
        [
          (start) =>
            tree(start)
              .cte('v', (d: any) => d.from({ y: 'tree' }).select(({ y }: any) => ({ ...kept(y), level: y.depth })))
              .from('v'),
          'level',
        ],
        [(start) => db.from({ q: tree(start).from('tree') }), 'depth', true],
      ];
      /**
       * `fixed` marks what keeps all rows of a query or none, whatever they hold: only that is negated, so that no two real filters add up to
       * every row. `never` says that the condition column of every query never holds.
       */
      const condition = (
        below: (count: number) => number,
        x: any,
        of: { depth: string | undefined; never: boolean; compared: boolean; varies: boolean },
        deep: number,
      ): [any, boolean] => {
        const { depth, never, compared, varies } = of;

        if (deep > 0 && below(2)) {
          const [one, first] = condition(below, x, of, deep - 1);

          if (first && below(3) === 0) return [not(one), true];
          const [two, second] = condition(below, x, of, deep - 1);

          return [below(2) ? or(one, two) : and(one, two), first && second];
        }

        const names = [...NAMES_OF, ...(depth ? [depth] : [])];
        /**
         * The same condition asked by a query inside, over a table that has rows: in `exists()`, in a derived table there, or beside `in()` with
         * a query that gives every key where it holds.
         */
        const asked = ([leaf, whole]: [any, boolean]): [any, boolean] => {
          const way = below(8);
          const rows = () => db.from({ k: 'written_alone' }).where(() => leaf);
          const ids = () => rows().select(({ k }: any) => ({ id: k.id }));

          if (way === 0) return [exists(ids()), whole];
          if (way === 1) return [exists(db.from({ z: ids() }).select(({ z }: any) => ({ id: z.id }))), whole];
          if (way === 2) return [x.key.in(db.from({ z: ids() }).select(({ z }: any) => ({ id: z.id }))), whole];

          return [leaf, whole];
        };
        const column = () => x[names[below(names.length)]!];
        const fixed: (() => any)[] = [
          () => column().isNotNull(),
          () => column().isNull(),
          // A column that is NULL in every query is compared with nothing.
          ...(compared && !varies ? [() => x.c.eq(7)] : []),
          () => x.twin.eq(x.key),
          () => x.count.notIn([]),
          () => x.count.eq(x.count),
          ...(never ? [() => x.flag, () => not(x.flag), () => x.flag.eq(false)] : []),
          ...(depth ? [() => x[depth].gte(below(2)), () => x[depth].eq(below(2))] : []),
        ];
        const real: (() => any)[] = [
          () => x.key.gt(1 + below(3)),
          () => x.n.eq(1 + below(2)),
          ...(compared ? [() => x.c.eq(1 + below(2))] : []),
          () => x.key.eq(x.n),
          ...(compared && varies ? [() => x.c.eq(7)] : []),
          // No group has more than one row, but only the data says so.
          () => x.count.gt(1),
          () => x.top.eq(1),
          ...(never ? [] : [() => x.flag]),
        ];

        return asked(below(3) ? [fixed[below(fixed.length)]!(), true] : [real[below(real.length)]!(), false]);
      };
      const built = (shape: number, from: Body, where: (x: any, depth: string | undefined) => any) => {
        const [query, depth, aliased] = SHAPES[shape]!;
        const at = (row: any) => (aliased ? row.q : row);

        return query(body(from))
          .where((row: any) => where(at(row), depth))
          .select((row: any) => ({ key: at(row).key }));
      };
      const judged = async (list: () => any): Promise<{ holds: string; found: number }> => {
        let holds = '';
        const query = db.from('written_alone').where((t: any) => {
          const id = nodeOf(t.id);

          if (id?.kind !== 'column') throw new Error('no column');
          const chosen = t.id.in(list());

          holds = truth(nodeOf(chosen)!, rowOf(connections.metadata(), 'written_alone', id.source));

          return chosen;
        });
        const found = (await query.rows()).length;

        return { holds, found };
      };
      const allowed = (holds: string) => holds === 'some' || holds === 'none';
      const looser: string[] = [];
      const refused: string[] = [];
      let passed = 0;

      for (let seed = 1; seed <= 4000; seed++) {
        const shape = seed % SHAPES.length;
        const from = drawnBody(numbersFrom(seed * 104_729));
        const never = from.sides.every(({ flag }) => flag > 0);
        const compared = from.sides.every(({ c }) => c !== 2);
        const varies = from.sides.some(({ c }) => c === 0);
        const { holds, found } = await judged(() =>
          built(shape, from, (x, depth) => condition(numbersFrom(seed * 7919), x, { depth, never, compared, varies }, 2)[0]),
        );

        if (!allowed(holds)) continue;
        passed++;
        if (found === stored.length) looser.push(`${seed} (${shape}): ${holds} of ${JSON.stringify(from)}`);
      }

      const plain: Side = { c: 0, flag: 0, where: undefined, under: false, grouped: false };
      const filters: [Body, (x: any) => any][] = [
        [{ sides: [plain] }, (x) => x.key.gt(2)],
        [{ sides: [plain] }, (x) => x.n.eq(1)],
        [{ sides: [plain] }, (x) => x.c.eq(1)],
        [{ sides: [{ ...plain, under: true }] }, (x) => x.flag],
        [{ sides: [plain] }, (x) => not(x.flag)],
        [{ sides: [{ ...plain, grouped: true }] }, (x) => or(x.count.gt(1), x.key.gt(2))],
        [{ sides: [{ ...plain, grouped: true }] }, (x) => x.top.eq(1)],
        [
          { sides: [plain] },
          (x) =>
            exists(
              db
                .from({ z: db.from({ k: 'written_alone' }).select(({ k }: any) => ({ id: k.id, n: k.n })) })
                .where(({ z }: any) => and(z.id.eq(x.key), z.n.eq(1)))
                .select(({ z }: any) => ({ id: z.id })),
            ),
        ],
        [
          {
            sides: [
              { ...plain, where: 0 },
              { ...plain, where: 2 },
            ],
            operator: 'union',
          },
          (x) => x.c.isNotNull(),
        ],
      ];

      for (const shape of SHAPES.keys())
        for (const [index, [from, filter]] of filters.entries()) {
          const { holds, found } = await judged(() => built(shape, from, (x) => filter(x)));

          if (!allowed(holds) || found === stored.length) refused.push(`${shape}, filter ${index}: ${holds}`);
        }

      await db.deleteFrom('written_alone').all().run();
      expect(looser.slice(0, 10)).toEqual([]);
      expect(refused).toEqual([]);
      expect(passed).toBeGreaterThan(500);
    },
  );
});

it('judges each part once, also a query that many columns refer to', () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const row = source('written', 'written', false);
  const inner = source('written_nodes', 'n', true);
  let reads = 0;
  let level: SelectNode = select({ from: inner, columns: names.map((name) => output(name, column(inner, 'id'))) });

  // Followed column by column without a memory, the last level is 36 to the power of 4 visits.
  for (let depth = 0; depth < 4; depth++) {
    const query = level;
    const from = Object.freeze({
      kind: 'derived' as const,
      alias: `q${depth}`,
      get query() {
        reads++;

        return query;
      },
    });
    const all = (): ExpressionNode =>
      sqlPiece(
        ['', '', '', '', '', '', ''],
        names.map((name) => column(from, name)),
      );

    level = select({ from, columns: names.map((name) => output(name, all())) });
  }

  expect(truth({ ...level, limit: 1 }, { source: row, nullable: () => false })).toBe('unknown');
  expect(reads).toBeLessThan(1000);
});

/** Sixteen levels, each of which asks for the one below twice: without a memory that is 65536 visits of the last one. */
describe('judges each part once', () => {
  const DEPTH = 16;
  const table = source('written', 'written', false);
  const row = { source: table, nullable: () => false };
  let reads = 0;

  /** A node whose property counts how often it is read. */
  const counted = <N extends object>(node: N, key: keyof N): N => {
    const value = node[key];

    return Object.freeze(
      Object.defineProperty({ ...node }, key, {
        enumerable: true,
        get: () => {
          // A walk that doubles with each level fails here, and does not hang.
          if (++reads > 100_000) throw new Error('reads without end');

          return value;
        },
      }),
    );
  };
  const doubled = (leaf: ExpressionNode): ExpressionNode => {
    let level = leaf;

    for (let depth = 0; depth < DEPTH; depth++) level = counted(logic('and', [level, level]), 'parts');

    return level;
  };
  /** A query that reads the one below twice, from and joined. */
  const nested = (): SelectNode => {
    let query = select({ from: source('written_nodes', 'n', true), columns: [output('id', param(1) as never)] });

    for (let depth = 0; depth < DEPTH; depth++) {
      const below = query;
      const from = counted(derived(below, `a${depth}`), 'query');
      const again = counted(derived(below, `b${depth}`), 'query');

      // Nothing here names the row, so both are followed to the end.
      const on = column(source('written_nodes', 'other', true), 'id');

      query = select({ from, joins: [join('inner', again, on)], columns: [output('id', column(from, 'id'))] });
    }

    return query;
  };
  /** Queries with a name, each of which reads the one before it twice. */
  const chained = (): SelectNode => {
    let query = select({ from: source('written_nodes', 'n', true), columns: [output('id', param(1) as never)] });

    for (let depth = 0; depth < DEPTH; depth++) {
      const named = counted(cteNode(`q${depth}`, query), 'query');
      const [from, again] = [cteSource(named, `a${depth}`), cteSource(named, `b${depth}`)];
      const on = compare('eq', column(from, 'id'), column(again, 'id'));

      query = select({ from, joins: [join('inner', again, on)], columns: [output('id', column(from, 'id'))] });
    }

    return query;
  };
  /** Forty queries with a name, each of which joins the one before twice and takes all() of both, read without select(). */
  const joined = (): SelectNode => {
    let named = cteNode('j0', select({ from: source('written', 'o', false), columns: [output('id', param(1) as never)] }));

    for (let depth = 1; depth <= 40; depth++) {
      const below = counted(named, 'query');
      const [first, second] = [cteSource(below, 'a'), cteSource(below, 'b')];
      const on = compare('eq', column(first, 'id'), column(second, 'id'));
      const columns = [first, second].map((of) => output(of.alias, allOf(of, [])));

      named = cteNode(`j${depth}`, select({ from: first, joins: [join('inner', second, on)], columns }));
    }

    const from = cteSource(named, 'x');

    return select({ from, where: compare('eq', column(from, 'id'), param(1)) });
  };
  /** Forty queries with a name, each of which left joins the one before to itself, asked for the ids of the last. */
  const leftJoined = (): SelectNode => {
    let named = cteNode('l0', select({ from: source('written', 'o', false), columns: [output('id', param(1) as never)] }));

    for (let depth = 1; depth <= 40; depth++) {
      const below = counted(named, 'query');
      const [first, second] = [cteSource(below, 'a'), cteSource(below, 'b')];
      const on = compare('eq', column(first, 'id'), column(second, 'id'));

      named = cteNode(
        `l${depth}`,
        select({ from: first, joins: [join('left', second, on)], columns: [output('id', column(first, 'id'))] }),
      );
    }

    const from = cteSource(named, 'x');

    return select({ from, columns: [output('id', column(from, 'id'))] });
  };
  /**
   * Forty queries with a name, each the one before put together with itself, and a condition on a column of the last. The column is the same
   * in every row, so that no walk of it ends at its first part.
   */
  const unions = (selected: boolean, operator: 'union' | 'except' | 'intersect' = 'union'): SelectNode => {
    let named = cteNode('q0', select({ from: source('written', 'o', false), columns: [output('id', param(1) as never)] }));

    for (let depth = 1; depth <= 40; depth++) {
      const below = counted(named, 'query');
      const half = (alias: string) => select({ from: cteSource(below, alias) });

      named = cteNode(`q${depth}`, select({ from: combined(operator, half('a'), half('b')) }));
    }

    const from = cteSource(named, 'x');
    const where = compare('eq', column(from, 'id'), param(1));

    return select({ from, where, ...(selected && { columns: [output('id', column(from, 'id'))] }) });
  };
  /**
   * Forty queries with a name, each of which computes its columns from two uses of a column of the one before, under a condition on the
   * last. Followed without a memory, the first column is reached 2 to the power of 40 times.
   */
  const computed = (where: (x: Source) => ExpressionNode): SelectNode => {
    const first = source('written', 'o', false);
    const leaf = () => counted(coalesceNode(param(1) as never, param(2)), 'of');
    let named = cteNode(
      'c0',
      select({ from: first, columns: [output('id', column(first, 'id')), output('c', leaf()), output('e', leaf())] }),
    );

    for (let depth = 1; depth <= 40; depth++) {
      const y = cteSource(named, 'y');
      const twice = (name: string): ExpressionNode => coalesceNode(column(y, name), column(y, name));

      named = cteNode(
        `c${depth}`,
        select({ from: y, columns: [output('id', column(y, 'id')), output('c', twice('c')), output('e', twice('e'))] }),
      );
    }

    const x = cteSource(named, 'x');

    return select({ from: x, where: where(x), columns: [output('id', column(x, 'id'))] });
  };
  // A row of its own: how often a condition is put into a query is counted by the row.
  const reading = (where: (x: Source) => ExpressionNode) => truth(inQuery(column(table, 'id'), computed(where)), { ...row });
  /** `id in (select id … where id in (…) and id in (…))`, each level on the table of the row. */
  const inItself = (): ExpressionNode => {
    let from = source('written', 'o0', true);
    let query = select({ from, columns: [output('id', column(from, 'id'))] });

    for (let depth = 1; depth <= DEPTH; depth++) {
      const next = source('written', `o${depth}`, true);
      const where = logic('and', [inQuery(column(next, 'id'), query), inQuery(column(next, 'id'), query)]);

      from = next;
      query = select({ from, where: counted(where, 'parts'), columns: [output('id', column(from, 'id'))] });
    }

    return inQuery(column(table, 'id'), query);
  };

  /** `has()` over a foreign key every row has, each level asked for twice by the one above it: without a memory, four times. */
  const related = (): [ExpressionNode, Row] => {
    const LEVELS = 8;
    const ofTable = (of: Source): Row => ({
      source: of,
      nullable: () => false,
      relation: () => ({ table: 'written', required: true }),
      related: (_, next) => ofTable(next),
    });
    const sources = Array.from({ length: LEVELS + 1 }, (_, depth) => relatedSource(`r${depth}`));
    let where: ExpressionNode = nullCheck(true, column(sources[LEVELS]!, 'id'));

    for (let depth = LEVELS; depth > 0; depth--) {
      const query = select({ from: sources[depth]!, where });
      const has = () => relation('has', sources[depth - 1]!, 'parent', false, query);

      where = counted(logic('and', [has(), has()]), 'parts');
    }

    return [where, ofTable(sources[0]!)];
  };

  it.each<[string, () => unknown]>([
    ['of a condition', () => truth(doubled(column(table, 'id')), row)],
    ['of its negation', () => truth(doubled(column(table, 'id')), row, true)],
    ['of what is never NULL', () => truth(nullCheck(false, doubled(column(table, 'id'))), row)],
    ['of the rows a query finds', () => truth(existsNode(nested()), row)],
    ['of what a query reads like a table', () => truth(compare('eq', existsNode(nested()), param(1)), row)],
    ['of the rows a query with a name gives', () => truth(existsNode(chained()), row)],
    ['of two that say the same', () => truth(compare('eq', chained(), chained()), row)],
    ['of a list of them', () => truth(inQuery(column(table, 'id'), chained()), row)],
    ['of one beside a column', () => truth(compare('eq', column(table, 'id'), chained()), row)],
    ['of an aggregate of one', () => truth(compare('gt', aggregate('max', column(chained().from, 'id')), param(1)), row)],
    ['of a query on the table itself', () => truth(inItself(), row)],
    ['of the filter of a relation, for the related row', () => truth(...related())],
    ['of a column of queries with a name put together', () => truth(inQuery(column(table, 'id'), unions(true)), { ...row })],
    ['of the columns they give, where none is selected', () => truth(inQuery(column(table, 'id'), unions(false)), { ...row })],
    [
      'of whether except() over queries with a name finds none',
      () => truth(existsNode(unions(true, 'except')), { ...row }, true),
    ],
    [
      'of a list of what intersect() over queries with a name leaves, negated',
      () => truth(inQuery(column(table, 'id'), unions(true, 'intersect')), { ...row }, true),
    ],
    [
      'of a list of forty left joins over queries with a name',
      () => truth(inQuery(column(table, 'id'), leftJoined()), { ...row }),
    ],
    [
      'of the columns that queries with a name take by all() of two',
      () => truth(inQuery(column(table, 'id'), joined()), { ...row }),
    ],
    ['of a column computed twice over, compared with a value', () => reading((x) => compare('gt', column(x, 'c'), param(1)))],
    ['of two columns computed alike, compared', () => reading((x) => compare('eq', column(x, 'c'), column(x, 'e')))],
    [
      'of a column computed twice over, compared with itself',
      () => reading((x) => compare('eq', column(x, 'c'), column(x, 'c'))),
    ],
    ['of whether one is NULL', () => reading((x) => nullCheck(false, column(x, 'c')))],
  ])('%s', (_, judged) => {
    reads = 0;
    judged();
    expect(reads).toBeLessThan(1000);
  });
});

async function textOf(connections: Connections, query: { rows(): Promise<unknown> }): Promise<string> {
  let text = '';
  const stop = connections.onQuery((event) => void (text = event.sql));

  try {
    await query.rows();
  } finally {
    stop();
  }

  return text;
}
