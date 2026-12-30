/**
 * Random calls of a repository that overrides `query()` with state of its object, on every object that code of an app can hold: the one
 * it made, a copy, and the copy in the callback of a transaction. Each call is compared with what JavaScript says of the rows.
 */
import type { Connections } from '../../connections.ts';
import { and, databaseOf, not, Repository } from '../index.ts';
import { TABLES, without, type Row, type Tables } from './random-model.ts';
import { numbersFrom } from './random-queries.ts';
import { ROLL_BACK, tablesOf, textOf as text } from './random-run.ts';

/** What an object of the repository shows. An app keeps a tenant or a user like this. */
interface State {
  low: number;
  high: number;
  but: string;
}
const shows = ({ low, high, but }: State, row: Row): boolean =>
  (row.m as number) >= low && (row.m as number) <= high && row.t !== null && row.t !== but;

class Notes extends Repository<any, any> {
  static table = 'random_notes';
  state: State = { low: 1, high: 6, but: 'none' };

  get database(): unknown {
    return this.db;
  }

  override query(): any {
    const { low, high, but } = this.state;

    return super
      .query()
      .where((note: any) => and(note.m.gte(low), note.m.lte(high)))
      .where((note: any) => not(note.t.eq(but)));
  }
}

/** The time of a soft delete is not known here: only whether there is one. */
const textOf = (row: any): string => text(row && 'deleted_at' in row ? { ...row, deleted_at: row.deleted_at !== null } : row);
const stateOf = (tables: Readonly<Record<string, readonly unknown[]>>) =>
  Object.entries(tables).map(([table, rows]) => [table, rows.map(textOf).toSorted()]);

const HOLDERS = ['own', 'using', 'transaction', 'linked'] as const;

type Holder = (typeof HOLDERS)[number];

/** The calls of one seed, or `undefined` where every answer is right. */
export async function repositoryDiffers(
  connections: Connections,
  seed: number,
  counted: (what: string) => void,
): Promise<string | undefined> {
  const below = numbersFrom(seed);
  const pick = <T>(of: readonly T[]): T => of[below(of.length)]!;
  const state = (): State => ({ low: 1 + below(3), high: 3 + below(4), but: pick(['none', 'a', 'b', 'c']) });
  const holder: Holder = pick(HOLDERS);
  const [first, second, later] = [state(), state(), state()];
  const told: string[] = [`${holder} ${JSON.stringify([first, second, later])}`];
  let tables: Tables = TABLES;

  /** One call on `notes`, which shows the rows that every one of `states` does. */
  async function call(notes: Notes, states: readonly State[]): Promise<string | undefined> {
    const all = tables.random_notes!;
    const visible = all.filter((row) => states.every((one) => shows(one, row)));
    // `query()` itself is code of the app: called on the copy it knows only what the copy holds. The methods ask both objects.
    const queried = all.filter((row) => shows(states.at(-1)!, row));
    const alive = visible.filter((row) => row.deleted_at === null);
    const id = 1 + below(8);
    const one = (of: readonly Row[]) => of.find((row) => row.id === id);
    const texts = (rows: readonly unknown[]) => rows.map(textOf).toSorted();
    const change = (row: Row | undefined, values: Row) => {
      if (row) tables = { ...tables, random_notes: all.map((other) => (other === row ? { ...row, ...values } : other)) };
    };
    const values = { n: below(9), m: 1 + below(6) };
    const update = async (run: () => Promise<any>, read: (got: any) => unknown): Promise<[unknown, unknown]> => {
      const row = one(alive);

      change(row, values);

      return [row ? textOf({ ...row, ...values }) : 'none', await run().then(read)];
    };
    const written = async (row: Row | undefined, apply: () => void, run: () => Promise<boolean>): Promise<[unknown, unknown]> => {
      if (row) apply();

      return [row !== undefined, await run()];
    };
    const calls: Record<string, () => Promise<[expected: unknown, got: unknown]>> = {
      find: async () => [textOf(one(alive) ?? null), textOf((await notes.find(id)) ?? null)],
      exists: async () => [one(alive) !== undefined, await notes.exists(id)],
      count: async () => [alive.length, await notes.count()],
      pluck: async () => [alive.map((row) => row.id).toSorted(), (await notes.pluck('id')).toSorted()],
      query: async () => [texts(queried.filter((row) => row.deleted_at === null)), texts(await notes.query().rows())],
      'query().withTrashed()': async () => [texts(queried), texts(await notes.query().withTrashed().rows())],
      chunk: async () => [alive.map((row) => row.id), (await Array.fromAsync(notes.chunk(2))).flat().map((row: any) => row.id)],
      update: () =>
        update(
          () => notes.update(id, values),
          (row) => (row ? textOf(row) : 'none'),
        ),
      tryUpdate: () =>
        update(
          () => notes.tryUpdate(id, values),
          (result) => (result.ok ? textOf(result.value) : 'none'),
        ),
      delete: () =>
        written(
          one(alive),
          () => change(one(alive), { deleted_at: 'now' }),
          () => notes.delete(id),
        ),
      restore: () => {
        const row = one(visible.filter((row) => row.deleted_at !== null));

        return written(
          row,
          () => change(row, { deleted_at: null }),
          () => notes.restore(id),
        );
      },
      forceDelete: () =>
        written(
          one(visible),
          () => void (tables = without(tables, 'random_notes', [one(visible)!]).left),
          () => notes.forceDelete(id),
        ),
    };
    const name = pick(Object.keys(calls));
    const kept = one(all) !== undefined && one(visible) === undefined;

    told.push(`${name}(${id}) ${JSON.stringify(values)}`);
    const [expected, got] = await calls[name]!().catch((error: unknown) => ['an answer', `${error}`]);

    counted(`${holder}: ${name}`);
    // A row that is there, and that only the state of the object leaves out.
    if (kept) counted(`${name} beside a row that is left out`);

    return JSON.stringify(expected) === JSON.stringify(got)
      ? undefined
      : `gives    ${JSON.stringify(got)}\nexpected ${JSON.stringify(expected)}`;
  }

  /** Several calls after each other, then every table. */
  async function several(on: readonly (() => readonly [Notes, readonly State[]])[]): Promise<string | undefined> {
    for (let left = 5; left > 0; left--) {
      const failure = await call(...pick(on)());

      if (failure) return failure;
    }

    return undefined;
  }

  const notes = new Notes(connections);
  let failure: string | undefined;
  const ended = async (db: any, on: Parameters<typeof several>[0]): Promise<never> => {
    failure = await several(on);
    if (!failure) {
      const [got, expected] = [stateOf(await tablesOf(db)), stateOf(tables)];

      if (JSON.stringify(got) !== JSON.stringify(expected))
        failure = `leaves   ${JSON.stringify(got)}\nexpected ${JSON.stringify(expected)}`;
    }

    throw ROLL_BACK;
  };

  const runs: Record<Holder, () => Promise<unknown>> = {
    own: () => connections.transaction((trx) => ((notes.state = first), ended(databaseOf(trx as any), [() => [notes, [first]]]))),
    using: () =>
      connections.transaction((trx) => {
        notes.state = first;
        const copy = notes.using(trx as any);

        copy.state = second;

        return ended(databaseOf(trx as any), [() => [notes, [first]], () => [copy, [second]]]);
      }),
    transaction: () => {
      notes.state = first;

      return notes.transaction(
        (same) => ((same.state = second), ended(databaseOf(connections), [() => [same, [second]], () => [notes, [second]]])),
      );
    },
    // On a handle of its own the callback gets a copy: it shows what both objects do, whatever either is told, and when.
    linked: () => {
      const bound = notes.using(connections.get() as any);

      bound.state = first;

      return bound.transaction((copy) => {
        let original = first;

        copy.state = second;

        return ended(copy.database, [
          () => [copy, [original, second]],
          () => ((bound.state = original = later), [copy, [original, second]]),
        ]);
      });
    },
  };

  await runs[holder]().catch((error: unknown) => {
    if (error !== ROLL_BACK) failure ??= `${(error as Error).stack}`;
  });

  return failure && [failure, ...told].join('\n');
}
