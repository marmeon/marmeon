import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { written, type WrittenTables } from './__fixtures__/written.ts';
import { and, coalesce, exists, nodeOf, not, or, sql } from './builder.ts';
import { countOf, databaseOf, has } from './index.ts';
import { rowOf, truth, type Row } from './effective.ts';
import {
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
    );
  const boolean = (t: any, deep: number): any =>
    pick(
      () => t.active,
      () => coalesce(t.active, true),
      () => condition(t, deep - 1),
    );
  const query = (t: any, deep: number): any => {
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
    for (let seed = 1; seed <= 6000; seed++) {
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
