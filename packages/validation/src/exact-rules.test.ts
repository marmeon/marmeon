import type { ValidationContext } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { rules as r } from './index.ts';

type Row = Record<string, unknown>;
type Comparison =
  | { column: string; value: unknown; matches?: (stored: unknown) => boolean; none?: true; unsupported?: string }
  | undefined;

/** The server compares loosely: numbers by value, so `'05'` finds the row of `5`, and text without regard to case. */
const loose = (a: unknown, b: unknown) =>
  typeof a === 'string' && typeof b === 'string' && Number.isNaN(Number(a))
    ? a.toLowerCase() === b.toLowerCase()
    : typeof a === 'string' || typeof b === 'string'
      ? Number(a) === Number(b)
      : a === b;

/** A column of this fake's one table (`rows`) comes back under its bare name, as from a database. */
const bare = (name: string) => name.replace(/^rows\./, '');

class Query {
  readonly #rows: readonly Row[];
  readonly #steps: string[];
  #filters: ((row: Row) => boolean)[] = [];
  #columns: string[] = [];
  #limit = Infinity;
  constructor(rows: readonly Row[], steps: string[]) {
    this.#rows = rows;
    this.#steps = steps;
  }

  select(name: string): this {
    this.#steps.push(`select ${name}`);
    this.#columns.push(bare(name));

    return this;
  }

  where(name: string, operator: string, value: unknown): this {
    const column = bare(name);

    this.#steps.push(`where ${name} ${operator} ${String(value)}`);
    this.#filters.push(
      operator === '='
        ? (row) => loose(row[column], value)
        : operator === 'in'
          ? (row) => (value as unknown[]).some((one) => loose(row[column], one))
          : (row) => !loose(row[column], value),
    );

    return this;
  }

  limit(count: number): this {
    this.#steps.push(`limit ${count}`);
    this.#limit = count;

    return this;
  }

  async execute(): Promise<Row[]> {
    // Only the selected columns come back, as from a database.
    return this.#rows
      .filter((row) => this.#filters.every((filter) => filter(row)))
      .slice(0, this.#limit)
      .map((row) => Object.fromEntries(this.#columns.map((column) => [column, row[column]])));
  }

  async executeTakeFirst(): Promise<Row | undefined> {
    return (await this.execute())[0];
  }
}

/** A repository whose `exactComparison` answers by a script: the column's kind is `integer` (`id`), text (`email`), or none (`blob`, a type that cannot be compared exactly). */
function repository(rows: Row[]) {
  const steps: string[] = [];
  const Repo = class {
    query() {
      return new Query(rows, steps);
    }

    async exactComparison(name: string, value: unknown): Promise<Comparison> {
      const column = name.replace(/^rows\./, '');

      if (name.includes('.') && !name.startsWith('rows.')) throw new TypeError(`${name} names another table`);
      if (column === 'blob') return { column, value, unsupported: 'time' };
      if (column === 'email')
        return typeof value === 'string'
          ? { column, value, matches: (stored) => stored === value }
          : { column, value, none: true };

      return typeof value === 'number' || (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value))
        ? { column, value: Number(value), matches: (stored) => stored === Number(value) }
        : { column, value, none: true };
    }
  };

  return { Repo, steps };
}

const check = async (rule: any, value: unknown, Repo: unknown, ctx: object = {}) => {
  const libraryOptions = {
    marmeon: { resolve: () => new (Repo as new () => object)(), ctx, live: false } as unknown as ValidationContext,
  };
  const answer = await rule['~standard'].validate(value, { libraryOptions });

  return answer.issues === undefined;
};

describe('unique and exists where the server compares loosely', () => {
  const rows = (): Row[] => [
    { id: 5, email: 'a@x.test', team: 1 },
    { id: 6, email: 'b@x.test', team: 2 },
  ];

  it('unique counts a row the server finds as taken, even for a value that is no stored value (null → the loose query)', async () => {
    const { Repo, steps } = repository(rows());

    expect(await check(r.string().unique(Repo, 'id' as never), '5abc', Repo)).toBe(true); // the fake server does not find '5abc'
    expect(await check(r.string().unique(Repo, 'id' as never), '05', Repo)).toBe(false);
    expect(steps).toContain('where id = 05');
    // The value that cannot be stored goes to the server as it is, not as a converted one.
    expect(await check(r.string().unique(Repo, 'id' as never), ' 5', Repo)).toBe(false);
  });

  it('exists fails for a value no stored value can be, and for a loose row that is not the one asked for', async () => {
    const { Repo } = repository(rows());

    expect(await check(r.string().exists(Repo, 'id' as never), '5abc', Repo)).toBe(false);
    expect(await check(r.string().exists(Repo, 'id' as never), '05', Repo)).toBe(false);
    expect(await check(r.string().exists(Repo, 'id' as never), '5', Repo)).toBe(true);
    // The server finds `A@x.test` for `a@x.test`: that counts for unique, not for exists.
    expect(await check(r.string().exists(Repo, 'email' as never), 'A@X.test', Repo)).toBe(false);
    expect(await check(r.string().unique(Repo, 'email' as never), 'A@X.test', Repo)).toBe(false);
    expect(await check(r.string().exists(Repo, 'id' as never), ' 5', Repo)).toBe(false);
    expect(await check(r.string().exists(Repo, 'id' as never), '7', Repo)).toBe(false);
  });

  it('exists on a type that cannot be compared exactly throws, naming r.custom()', async () => {
    const { Repo } = repository(rows());

    await expect(check(r.string().exists(Repo, 'blob' as never), 'x', Repo)).rejects.toThrow(/r\.custom\(\)/);
  });

  it("the ignored row is left out by what it stores, not by the server's loose match", async () => {
    const { Repo, steps } = repository(rows());
    const ignoring = (ignore: unknown) => r.string().unique(Repo, 'email' as never, { ignore: () => ignore });

    expect(await check(ignoring(5), 'a@x.test', Repo)).toBe(true);
    expect(await check(ignoring('05'), 'a@x.test', Repo)).toBe(false);
    expect(await check(ignoring('5abc'), 'a@x.test', Repo)).toBe(false);
    expect(await check(ignoring(6), 'a@x.test', Repo)).toBe(false);
    // Rows are read past the ignored ones (several may be left out); without an ignored value, one.
    expect(steps).toContain('limit 50');
    steps.length = 0;
    expect(await check(r.string().unique(Repo, 'email' as never), 'zzz', Repo)).toBe(true);
    expect(steps).toContain('limit 1');
  });

  it('ignoreColumn equal to the column compares what the column stores', async () => {
    const { Repo } = repository(rows());
    const rule = r.string().unique(Repo, 'email' as never, { ignore: () => 'a@x.test', ignoreColumn: 'email' });

    expect(await check(rule, 'a@x.test', Repo)).toBe(true);
    expect(
      await check(
        r.string().unique(Repo, 'email' as never, { ignore: () => 'A@x.test', ignoreColumn: 'email' }),
        'a@x.test',
        Repo,
      ),
    ).toBe(false);
  });

  it('a where option narrows the rows on the exact path too', async () => {
    const { Repo } = repository(rows());
    const narrowed = (team: number) => ({ where: (query: any) => query.where('team', '=', team) });

    expect(await check(r.string().exists(Repo, 'id' as never, narrowed(1)), '5', Repo)).toBe(true);
    expect(await check(r.string().exists(Repo, 'id' as never, narrowed(2)), '5', Repo)).toBe(false);
    expect(await check(r.string().unique(Repo, 'id' as never, narrowed(2)), '5', Repo)).toBe(true);
    expect(await check(r.string().unique(Repo, 'id' as never, narrowed(1)), '5', Repo)).toBe(false);
  });

  it('unique with an ignore reads past the ignored rows: two rows of a group left out, a third holds the value', async () => {
    const { Repo } = repository([
      { id: 1, email: 'a@x.test', group: 7 },
      { id: 2, email: 'a@x.test', group: 7 },
      { id: 3, email: 'a@x.test', group: 8 },
    ]);

    expect(
      await check(r.string().unique(Repo, 'email' as never, { ignore: () => 7, ignoreColumn: 'group' }), 'a@x.test', Repo),
    ).toBe(false);
    expect(
      await check(r.string().unique(Repo, 'email' as never, { ignore: () => 7, ignoreColumn: 'group' }), 'b@x.test', Repo),
    ).toBe(true);
  });

  it('unique with an ignore: a read that fills the cap with rows that are all left out counts as taken', async () => {
    const many = Array.from({ length: 50 }, (_, id) => ({ id, email: 'a@x.test', group: 7 }));
    const { Repo } = repository(many);

    expect(
      await check(r.string().unique(Repo, 'email' as never, { ignore: () => 7, ignoreColumn: 'group' }), 'a@x.test', Repo),
    ).toBe(false);
    const fewer = repository(many.slice(0, 49));

    expect(
      await check(
        r.string().unique(fewer.Repo, 'email' as never, { ignore: () => 7, ignoreColumn: 'group' }),
        'a@x.test',
        fewer.Repo,
      ),
    ).toBe(true);
  });

  it('unique on a type that cannot be compared exactly asks loosely and counts the row as taken', async () => {
    const { Repo } = repository([{ id: 1, blob: '10:00:00' }]);

    expect(await check(r.string().unique(Repo, 'blob' as never), '10:00:00', Repo)).toBe(false);
    expect(await check(r.string().unique(Repo, 'blob' as never), '11:00:00', Repo)).toBe(true);
  });

  it('exists reads at most 50 rows: past them with no exact one it fails', async () => {
    const loosely = (count: number, last: unknown) =>
      Array.from({ length: count }, (_, id) => ({ id, email: id === count - 1 ? last : `A@X.test` }));
    const { Repo } = repository(loosely(60, 'a@x.test'));

    expect(await check(r.string().exists(Repo, 'email' as never), 'a@x.test', Repo)).toBe(false);
    const close = repository(loosely(49, 'a@x.test'));

    expect(await check(r.string().exists(close.Repo, 'email' as never), 'a@x.test', close.Repo)).toBe(true);
  });

  it('unique asks for the given form and the converted one: a row stored in either counts', async () => {
    const steps: string[] = [];

    class Repo {
      query() {
        return new Query([{ id: 1, email: 'ABC' }], steps);
      }

      async exactComparison(_column: string, value: unknown): Promise<Comparison> {
        return {
          column: 'email',
          value: String(value).toLowerCase(),
          matches: (stored) => stored === String(value).toLowerCase(),
        };
      }
    }
    expect(await check(r.string().unique(Repo, 'email' as never), 'ABC', Repo)).toBe(false);
    expect(steps).toContain('where email in ABC,abc');
  });

  it('a qualified ignoreColumn and a qualified column are read under their bare names', async () => {
    const { Repo } = repository(rows());
    const ignoring = (ignore: unknown) =>
      r.string().unique(Repo, 'rows.email' as never, { ignore: () => ignore, ignoreColumn: 'rows.id' });

    expect(await check(ignoring(5), 'a@x.test', Repo)).toBe(true);
    expect(await check(ignoring(6), 'a@x.test', Repo)).toBe(false);
    expect(await check(r.string().exists(Repo, 'rows.email' as never), 'a@x.test', Repo)).toBe(true);
  });

  it('a column of another table is refused, not read as a different column', async () => {
    const { Repo } = repository(rows());

    await expect(
      check(r.string().unique(Repo, 'email' as never, { ignore: () => 5, ignoreColumn: 'teams.id' }), 'a@x.test', Repo),
    ).rejects.toThrow(/names another table/);
  });

  it('a repository without exactComparison keeps the plain query', async () => {
    const steps: string[] = [];

    class Plain {
      query() {
        return new Query(rows(), steps);
      }
    }
    expect(await check(r.string().exists(Plain, 'id' as never), '5', Plain)).toBe(true);
    expect(steps).toEqual(['select id', 'where id = 5', 'limit 1']);
  });
});
