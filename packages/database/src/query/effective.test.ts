import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { written, type WrittenTables } from './__fixtures__/written.ts';
import { and, coalesce, exists, nodeOf, not, or, sql } from './builder.ts';
import { constant, countOf, databaseOf, has } from './index.ts';
import { rowOf, truth, type Row } from './effective.ts';
import {
  alive,
  column,
  compare,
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
  source,
  sqlPiece,
  type ExpressionNode,
  type SelectNode,
  type Source,
} from './nodes.ts';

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

/** Conditions of every form over the row `t`, some of them about nothing. `db` is the builder without its types. */
function conditions(db: any, below: (count: number) => number) {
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
  /** One query, or several put together in one of the four ways. */
  const query = (t: any, deep: number): any =>
    pick(
      () => single(t, deep),
      () => single(t, deep),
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
    const from = db.from({ [`n${deep}`]: 'written_nodes' });
    const own = (view: any) => view[`n${deep}`];
    const chosen = pick(
      () => from,
      () => from.fullJoin({ [`m${deep}`]: 'written_nodes' }, (view: any) => own(view).id.eq(view[`m${deep}`].id)),
      () => from.where((view: any) => own(view).id.eq(t.id)),
      () => from.where((view: any) => condition({ ...columns(own(view)), id: own(view).id }, deep - 1)),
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

  it('is so, for every row and for none, whatever the tables hold', async () => {
    const db: any = databaseOf<WrittenTables>(connections);
    const said = { every: 0, none: 0, some: 0, unknown: 0 };
    const checked: { build: (t: any) => any; holds: 'every' | 'none' }[] = [];
    const hanging: ((t: any) => any)[] = [];

    // The callback of a query gets columns of its source, so the tree is read from inside one and built anew from the same numbers.
    for (let seed = 1; seed <= 5000; seed++) {
      const build = (t: any) => conditions(db, numbersFrom(seed))(t, 3);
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

  it('is never looser than of the same condition written without them, and finds no row where it says none', async () => {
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
  });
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
          reads++;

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
    ['of a query on the table itself', () => truth(inItself(), row)],
    ['of the filter of a relation, for the related row', () => truth(...related())],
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
