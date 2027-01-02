// Small random statements, each compared with what `__fixtures__/random-model.ts` says of the same rows. The same numbers give the same
// statements in every run. The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set
// MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL.
//
// A failure names its seed. One alone: MARMEON_TEST_RANDOM_SEED=1979 MARMEON_TEST_RANDOM_COUNT=1. Many: another first seed and a larger
// count, on a server of your own.
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drivers } from '../__fixtures__/databases.ts';
import { testEncrypter } from '../__fixtures__/encrypter.ts';
import type { Connections } from '../connections.ts';
import { modelOf, TABLES, type Select } from './__fixtures__/random-model.ts';
import { builderOn, joinedStatement, randomStatement } from './__fixtures__/random-queries.ts';
import { repositoryDiffers } from './__fixtures__/random-repository.ts';
import { comparerOf, seed, textOf } from './__fixtures__/random-run.ts';
import { migrated } from './__fixtures__/written.ts';
import { countOf, cursorPaginate, databaseOf, has, many, one, related, sql as appSql } from './index.ts';

const given = (name: string): number | undefined => {
  const text = process.env[name];

  if (!text) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(text)) throw new RangeError(`${name} is a whole number from 1 on, not ${text}.`);

  return Number(text);
};
const FIRST = given('MARMEON_TEST_RANDOM_SEED');
const COUNT = given('MARMEON_TEST_RANDOM_COUNT');
/** Only the run that everybody has says that every form was built often enough. */
const usual = FIRST === undefined && COUNT === undefined;
const seeds = (count: number): number[] => Array.from({ length: COUNT ?? count }, (_, index) => (FIRST ?? 1) + index);
const timeout = 120_000 + (COUNT ?? 0) * 20;

/** In at least so many statements each was built, or made a difference: about half of what the usual run has. */
const LEAST: Readonly<Record<number, readonly string[]>> = {
  500: ['where decides', 'leftJoin decides', 'orderBy', 'compare', 'coalesce', 'rows'],
  250: [
    'innerJoin',
    'groupBy',
    'inQuery',
    'exists',
    'asValue',
    'not',
    'no rows',
    'limit decides',
    'query in from()',
    'orderBy with nulls',
    'in',
    'constant',
  ],
  150: [
    'rightJoin decides',
    'count',
    'having',
    'distinct',
    'offset',
    'in() of a query is null',
    'in() of a query is true',
    'not is null',
    'contains',
    'isNull',
    'isNotNull',
  ],
  80: [
    'union',
    'unionAll',
    'intersect',
    'except',
    'update',
    'delete',
    'groupBy decides',
    'has',
    'rows in an order',
    'max',
    'min',
    'and is null',
    'notIn is null',
  ],
  40: [
    'cte',
    'recursiveCte',
    'recursion',
    'union decides',
    'unionAll decides',
    'distinct decides',
    'update decides',
    'delete decides',
    'sum',
    'or is null',
    'has() is true',
    'has() is false',
  ],
  15: [
    'having decides',
    'intersect decides',
    'except decides',
    'foreign keys decides',
    'related',
    'countOf',
    'maxDepth',
    'recursion of several steps',
    'NULL in count() decides',
  ],
  5: ['many', 'one', 'where of a relation decides', 'soft deletes decides', 'NULL in max() decides', 'NULL in min() decides'],
};
/** Each form of {@link joinedStatement}. */
const FORMS = [
  'known key beside or() of an outer join',
  'contradicting values in the on of an outer join',
  'joins of queries, once for each row',
  'named query with a join, counted for each row',
  'list in the on of an outer join',
  'joined queries of one table, once for each row',
];
/** Each form of the grouped {@link joinedStatement}. */
const GROUPED = ['many', 'one', 'asValue'].map((read) => `groups with a query, read by ${read}`);
/** Each form of the {@link joinedStatement} with one row of an aggregate. */
const ALONE = ['many', 'one', 'asValue'].map((read) => `one row of an aggregate with a query, read by ${read}`);
/** Each form of the {@link joinedStatement} with one row of an aggregate by a key. */
const BY_KEY = ['many', 'one', 'asValue'].map((read) => `one row of an aggregate by a key, read by ${read}`);
/** Each form of the {@link joinedStatement} with pages of groups, by what its first order is. */
const PAGED = [
  'sum',
  'asValue',
  'coalesce',
  'compare',
  'column',
  'exists',
  'isNull',
  'and',
  'aggregate in a query',
  'in() in a query',
].map((by) => `pages of groups by ${by}`);
/** Each form of the merged {@link joinedStatement}. */
const MERGED = [
  'condition outside a computed query with an outer join',
  'exists() of a named query with an outer join',
  'exists() of a named query without an outer join',
];
const HOLDERS = ['own', 'using', 'transaction', 'linked'];
const CALLS = [
  'find',
  'exists',
  'count',
  'pluck',
  'query',
  'chunk',
  'update',
  'tryUpdate',
  'delete',
  'restore',
  'forceDelete',
  'query().withTrashed()',
];

/** Runs every seed, and shows the first few that differ. */
async function each(numbers: readonly number[], differs: (seed: number) => Promise<string | undefined>): Promise<void> {
  const failures: string[] = [];

  for (const number of numbers) {
    // A statement that cannot be built, and an error of the model, name their seed too.
    const failure = await differs(number).catch((error: unknown) => (error instanceof Error ? error.stack : `${error}`));

    if (failure) failures.push(`Seed ${number}\n${failure}`);
    if (failures.length === 3) break;
  }

  expect(failures.join('\n\n')).toBe('');
}

describe.each(drivers)('random statements, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await migrated(driver, 'random', 'random'));
    await seed(databaseOf(connections));
    // MySQL counts the rows of a table again when it likes, and takes another plan then: a seed would fail in one run and not in the next.
    if (driver === 'mysql')
      for (const table of Object.keys(TABLES)) {
        await sql.raw(`alter table ${table} stats_auto_recalc = 0`).execute(connections.get());
        await sql.raw(`analyze table ${table}`).execute(connections.get());
      }
  });
  afterAll(() => close());

  it('give what SQL says, and change the rows it says', { timeout }, async () => {
    const { compare, counts, stop } = comparerOf(connections, driver);

    try {
      await each(seeds(2000), (number) => compare(randomStatement(number)));
    } finally {
      stop();
    }

    if (!usual) return;
    const rare = Object.entries(LEAST).flatMap(([least, names]) =>
      names
        .filter((name) => (counts.get(name) ?? 0) < Number(least))
        .map((name) => `${name}: ${counts.get(name) ?? 0} of ${least}`),
    );
    const refused = [...counts.keys()].filter((name) => name.startsWith('refused'));

    expect(rare).toEqual([]);
    expect(refused).toHaveLength(driver === 'mysql' ? 2 : 0);
    expect(counts.get('fullJoin decides') ?? 0).toBeGreaterThanOrEqual(driver === 'mysql' ? 0 : 50);
  });

  it('give what SQL says of joins over an outer join and of queries inside queries', { timeout }, async () => {
    const { compare, counts, stop } = comparerOf(connections, driver);

    try {
      await each(seeds(1500), (number) => compare(joinedStatement(number)));
      await each(seeds(450), (number) => compare(joinedStatement(number, 'merged')));
    } finally {
      stop();
    }

    if (!usual) return;
    expect([...FORMS, ...MERGED].filter((form) => (counts.get(form) ?? 0) < 100)).toEqual([]);
  });

  // SECURITY: a query in a group reads the row of that group.
  it('give what SQL says of queries inside groups', { timeout }, async () => {
    const { compare, counts, stop } = comparerOf(connections, driver);

    try {
      await each(seeds(600), (number) => compare(joinedStatement(number, 'grouped')));
    } finally {
      stop();
    }

    if (!usual) return;
    expect(GROUPED.filter((form) => (counts.get(form) ?? 0) < 100)).toEqual([]);
  });

  // SECURITY: a query beside an aggregate without groups gives its value, also where the aggregate has no row.
  it('give what SQL says of a query beside an aggregate without groups', { timeout }, async () => {
    const { compare, counts, stop } = comparerOf(connections, driver);

    try {
      await each(seeds(600), (number) => compare(joinedStatement(number, 'alone')));
    } finally {
      stop();
    }

    if (!usual) return;
    expect(ALONE.filter((form) => (counts.get(form) ?? 0) < 100)).toEqual([]);
  });

  // SECURITY: a limit of 1 beside an aggregate without groups leaves each row outside its own.
  it('give what SQL says of one row of an aggregate beside a condition on a key', { timeout }, async () => {
    const { compare, counts, stop } = comparerOf(connections, driver);

    try {
      await each(seeds(600), (number) => compare(joinedStatement(number, 'key')));
    } finally {
      stop();
    }

    if (!usual) return;
    expect(BY_KEY.filter((form) => (counts.get(form) ?? 0) < 100)).toEqual([]);
  });

  // The statement without its pages too: its `having` is then the app's alone.
  it('give every page of groups once and in order', { timeout }, async () => {
    const { compare, stop } = comparerOf(connections, driver);
    const db = databaseOf(connections) as any;
    const encrypter = testEncrypter();
    const counts = new Map<string, number>();

    await each(seeds(600), async (number) => {
      const { order, ...of } = joinedStatement(number, 'paged') as Select;
      const whole = await compare({ ...of, order: [] });

      if (whole) return whole;
      // The page takes its order by the names of the values, and the key last.
      const column = order.slice(0, -1).map(({ by }) => Object.keys(of.select).find((name) => of.select[name] === by)!);
      const expected = modelOf(TABLES)
        .rowsOf({ ...of, order })
        .map(textOf);
      const got: string[] = [];
      let cursor: string | null = null;

      counts.set(of.form!, (counts.get(of.form!) ?? 0) + 1);

      // A page holds a row at least, so there are never more of them than rows.
      for (let turn = 0; turn <= expected.length; turn++) {
        const page: any = await cursorPaginate(
          builderOn(db).query({ ...of, order: [] }) as never,
          {
            column,
            key: 'id',
            direction: order[0]!.direction,
            perPage: 1 + (number % 3),
            cursor,
            encrypter,
          } as never,
        );

        got.push(...page.data.map(textOf));
        cursor = page.meta.nextCursor;
        if (!cursor) break;
      }

      return !cursor && JSON.stringify(got) === JSON.stringify(expected)
        ? undefined
        : `gives    ${got.join()}\nexpected ${expected.join()}\n${JSON.stringify(of)}`;
    });
    stop();

    if (!usual) return;
    expect(PAGED.filter((form) => (counts.get(form) ?? 0) < 25)).toEqual([]);
  });

  // SECURITY: a relation in a group reads the row of that group.
  it.each<[string, (team: any) => unknown, (read: any) => unknown, (notes: readonly number[]) => unknown]>([
    [
      'related()',
      (team) => related(team, 'notes' as never, (built: any) => built.select((note: any) => ({ id: note.id }))),
      (notes) => (notes as readonly { id: number }[]).map((note) => Number(note.id)).toSorted((a, b) => a - b),
      (notes) => notes,
    ],
    ['countOf()', (team) => countOf(team, 'notes' as never), Number, (notes) => notes.length],
    ['has()', (team) => has(team, 'notes' as never), Boolean, (notes) => notes.length > 0],
  ])('gives a relation in a group the rows of that group: %s', async (_, relation, got, expected) => {
    const db = databaseOf(connections) as any;
    const notesOf = (team: unknown): number[] =>
      TABLES.random_notes!.filter((note) => note.team_id === team && note.deleted_at === null).map((note) => Number(note.id));
    const teams = (await db
      .from({ o: 'random_teams' })
      .orderBy(({ o }: any) => o.id)
      .select(({ o }: any) => ({
        id: o.id,
        r: many(
          db
            .from({ t: 'random_teams' })
            .where(({ t }: any) => t.id.gte(o.id))
            .groupBy(({ t }: any) => t.id)
            .orderBy(({ t }: any) => t.id)
            .select(({ t }: any) => ({ id: t.id, notes: relation(t) })),
        ),
      }))
      .rows()) as { readonly r: readonly { readonly id: number; readonly notes: unknown }[] }[];
    const read = teams.flatMap(({ r }) => r);

    expect(read.length).toBeGreaterThan(teams.length);
    expect(read.map(({ notes }) => got(notes))).toEqual(read.map(({ id }) => expected(notesOf(id))));
  });

  // `in` may stand before it there, which takes no expression around the query.
  it('leaves a countOf() in sql of the app as it is', async () => {
    const db = databaseOf(connections) as any;
    const rows = (await db
      .from({ o: 'random_notes' })
      .orderBy(({ o }: any) => o.id)
      .select(({ o }: any) => ({
        r: one(
          db
            .from({ c: 'random_tags' })
            .where(({ c }: any) => c.id.lt(0))
            .select((_: any, f: any) => ({
              k: f.count(),
              x: appSql`case when count(*) = 0 and 1 in ${countOf(o, 'tags' as never)} then 1 else 0 end`,
            })),
        ),
      }))
      .rows()) as { readonly r: { readonly x: unknown } }[];

    expect(rows.map(({ r }) => Number(r.x))).toEqual([0, 0, 1, 1, 0, 0, 1]);
  });

  it('keep to an overridden query(), whatever object of the repository is asked', { timeout }, async () => {
    const counts = new Map<string, number>();
    const counted = (what: string) => void counts.set(what, (counts.get(what) ?? 0) + 1);

    await each(seeds(300), (number) => repositoryDiffers(connections, number, counted));
    if (!usual) return;
    const rare = CALLS.flatMap((call) => [
      ...HOLDERS.filter((holder) => (counts.get(`${holder}: ${call}`) ?? 0) < 8).map((holder) => `${holder}: ${call}`),
      ...((counts.get(`${call} beside a row that is left out`) ?? 0) < 30 ? [call] : []),
    ]);

    expect(rare).toEqual([]);
  });
});
