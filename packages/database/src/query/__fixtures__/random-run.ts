/** Runs random statements on a database and compares each with what the model says. */
import type { Connections, QueryEvent } from '../../connections.ts';
import type { TestDriver } from '../../__fixtures__/databases.ts';
import { databaseOf } from '../index.ts';
import { modelOf, TABLES, WRITTEN, type Query, type Row, type Write } from './random-model.ts';
import { builderOn } from './random-queries.ts';

/** A decimal comes as text with all of its digits, which no other text here looks like. */
const DECIMAL = /^-?\d+\.\d+$/;
const read = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(read)
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, read(inner)]))
      : typeof value === 'string' && DECIMAL.test(value)
        ? Number(value)
        : value;

export const textOf = (row: unknown): string =>
  JSON.stringify(read(row), (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );

/** Fills the tables: the keys to rows of the same table last. */
export async function seed(db: any): Promise<void> {
  const typed = (row: Row) =>
    Object.fromEntries(
      Object.entries(row).map(([name, value]) => [
        name,
        value === null
          ? null
          : name === 'at' || name === 'deleted_at'
            ? new Date(value as string)
            : name === 'd'
              ? String(value)
              : value,
      ]),
    );

  for (const [table, rows] of Object.entries(TABLES)) {
    await db
      .insertInto(table)
      .values(rows.map((row) => ({ ...typed(row), ...('parent_id' in row ? { parent_id: null } : {}) })))
      .run();
    for (const { id, parent_id } of rows)
      if (parent_id)
        await db
          .update(table)
          .set({ parent_id })
          .where((row: any) => row.id.eq(id))
          .run();
  }
}

/** Every node of a description. */
function* nodesOf(of: unknown): Generator<Record<string, unknown>> {
  if (typeof of !== 'object' || of === null) return;
  if (!Array.isArray(of)) yield of as Record<string, unknown>;
  for (const inner of Object.values(of)) yield* nodesOf(inner);
}

/** Whether the columns an update sets take each other's values, in a circle. */
function swaps(of: Query | Write): boolean {
  if (of.is !== 'update') return false;
  let left = Object.entries(of.set).map(([name, by]) => ({
    name,
    reads: new Set(
      [...nodesOf(by)]
        .filter((node) => node.is === 'column' && node.of === WRITTEN && node.name !== name)
        .map(({ name }) => name),
    ),
  }));

  // One that no other one still reads can be written last.
  for (let before = -1; before !== left.length;) {
    before = left.length;
    left = left.filter(({ name }) => left.some(({ reads }) => reads.has(name)));
  }

  return left.length > 0;
}

/** What MySQL has no way to say, and the builder refuses before anything is sent. */
const refusalOf = (driver: TestDriver, of: Query | Write): RegExp | undefined =>
  driver !== 'mysql'
    ? undefined
    : [...nodesOf(of)].some(({ type }) => type === 'full')
      ? /^MySQL has no full join, so the query was not sent/
      : swaps(of)
        ? /^MySQL carries out the assignments of set\(\) one after the other/
        : undefined;
/** The same statement with a left join in place of each full one. */
const withoutFull = <T>(of: T): T => JSON.parse(JSON.stringify(of, (_, value) => (value === 'full' ? 'left' : value)));

export const ROLL_BACK = new Error('roll back');
const isWrite = (of: Query | Write): of is Write => of.is === 'update' || of.is === 'delete';

/** What one statement does on a database, beside what the model says of it: `undefined`, or how they differ. */
export function comparerOf(connections: Connections, driver: TestDriver) {
  /** In how many statements each thing was built, or decided something. */
  const counts = new Map<string, number>();
  let met = new Set<string>();
  const counted = (what: string) => void met.add(what);
  const db = databaseOf(connections) as any;
  let log: QueryEvent[] = [];
  const stop = connections.onQuery((event) => void log.push(event));
  const chosenOf = (of: Write, changed: number, { chosen, alone }: { chosen: number; alone: number }) =>
    // A row that goes with another one that was chosen is counted by Postgres, and may be by the others.
    of.is === 'delete' && driver !== 'pgsql' && changed >= alone && changed <= chosen ? chosen : changed;

  async function compare(of: Query | Write): Promise<string | undefined> {
    met = new Set();
    try {
      return await differs(of);
    } catch (error) {
      return `${error instanceof Error ? error.stack : error}\n${JSON.stringify(of)}`;
    } finally {
      for (const what of met) counts.set(what, (counts.get(what) ?? 0) + 1);
    }
  }

  async function differs(of: Query | Write): Promise<string | undefined> {
    const refusal = refusalOf(driver, of);

    log = [];
    if (refusal) {
      const build = builderOn(db);
      const error = await (isWrite(of) ? build.write(of).run() : build.query(of).rows()).then(
        () => undefined,
        (error: unknown) => error,
      );

      counted(`refused: ${refusal.source}`);
      if (!(error instanceof TypeError) || !refusal.test(error.message) || log.length)
        return `is not refused with ${refusal}: ${error}`;

      return swaps(of) ? undefined : differs(withoutFull(of));
    }

    const model = modelOf(TABLES, counted);
    let expected: unknown;
    let got: unknown;

    if (isWrite(of)) {
      const { tables, ...counts } = model.written(of);

      expected = [counts.chosen, stateOf(tables)];
      await connections
        .transaction(async (trx) => {
          const inside = databaseOf(trx) as any;
          const changed = await builderOn(inside, counted).write(of).run();

          got = [chosenOf(of, changed, counts), stateOf(await tablesOf(inside))];
          throw ROLL_BACK;
        })
        .catch((error: unknown) => {
          if (error !== ROLL_BACK) got = `${error}`;
        });
    } else {
      const { order } = of.is === 'with' ? (of.body as Exclude<Query, { is: 'with' }>) : of;
      const as = (rows: readonly unknown[]) => (order.length ? rows.map(textOf) : rows.map(textOf).toSorted());
      const rows = model.rowsOf(of);

      expected = as(rows);
      counted(rows.length ? 'rows' : 'no rows');
      if (order.length) counted('rows in an order');
      got = await builderOn(db, counted)
        .query(of)
        .rows()
        .then(as, (error: unknown) => `${error}`);
    }

    if (JSON.stringify(expected) === JSON.stringify(got)) return undefined;
    const [sent] = log;

    return [
      `gives    ${JSON.stringify(got)}`,
      `expected ${JSON.stringify(expected)}`,
      sent ? `${sent.sql}\n${JSON.stringify(sent.parameters)}` : 'Nothing was sent.',
      JSON.stringify(of),
    ].join('\n');
  }

  return { compare, counts, stop };
}

export const stateOf = (tables: Readonly<Record<string, readonly unknown[]>>) =>
  Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.map(textOf).toSorted()]));

/** What every table holds. */
export async function tablesOf(db: any): Promise<Record<string, unknown[]>> {
  const state: Record<string, unknown[]> = {};

  for (const table of Object.keys(TABLES)) state[table] = await db.from(table).rows();

  return state;
}
