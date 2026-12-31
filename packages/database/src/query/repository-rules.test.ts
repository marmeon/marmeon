import type { Application } from '@marmeon/core';
import type { ValidationContext } from '@marmeon/router';
import { rules as r } from '@marmeon/validation';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crewModules, type CrewTables, seedCrews } from '../__fixtures__/crews.ts';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import { Migrator, Repository as KyselyRepository, type Connections } from '../index.ts';
import { kin, type KinTables, SECRET } from './__fixtures__/kin.ts';
import { Repository } from './index.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

class Users extends Repository<'twin_users', KinTables> {
  static table = 'twin_users' as const;
}
class KyselyUsers extends KyselyRepository<'twin_users', KinTables> {
  static table = 'twin_users' as const;
}

/** `holds` or `fails`, or the kind of error. */
type Verdict = 'holds' | 'fails' | { readonly error: string; readonly message: string };

describe.each(drivers)('unique() and exists() with a repository of the query builder, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let users: Users;
  let old: KyselyUsers;
  let log: { sql: string; parameters?: readonly unknown[] | undefined }[] = [];

  beforeAll(async () => {
    ({ connections, close } = await kin(driver, 'repository-rules'));
    users = new Users(connections);
    old = new KyselyUsers(connections);
    await users.count();
    connections.onQuery((event) => void log.push(event as never));
  });
  afterAll(() => close());

  const verdict = async (
    repository: object,
    kind: 'unique' | 'exists',
    column: string,
    value: unknown,
    options: object = {},
    ctx: object = {},
  ): Promise<Verdict> => {
    // A rule that lets every value through to the database.
    const rule = (r.value<any>(() => undefined) as any)[kind](Object, column, options);
    const context = { resolve: () => repository, ctx, live: false } as unknown as ValidationContext;

    try {
      const result = await rule['~standard'].validate(value, { libraryOptions: { marmeon: context } });

      return result.issues ? 'fails' : 'holds';
    } catch (error) {
      return { error: (error as Error).constructor.name, message: (error as Error).message };
    }
  };

  it('know taken, free and soft-deleted values', async () => {
    expect(await verdict(users, 'unique', 'email', 'ada@x.io')).toBe('fails');
    expect(await verdict(users, 'unique', 'twin_users.email', 'ada@x.io')).toBe('fails');
    expect(await verdict(users, 'unique', 'email', 'free@x.io')).toBe('holds');
    expect(await verdict(users, 'exists', 'email', 'ada@x.io')).toBe('holds');
    expect(await verdict(users, 'exists', 'email', 'free@x.io')).toBe('fails');
    // Row 5 is soft-deleted: its address is taken, and it is no row to refer to.
    expect(await verdict(users, 'unique', 'email', 'e"v\\e\n\u00e9@x.io')).toBe('fails');
    expect(await verdict(users, 'exists', 'email', 'e"v\\e\n\u00e9@x.io')).toBe('fails');
  });

  it('know a uuid in capitals', async () => {
    const [row] = await users
      .query()
      .orderBy((u) => u.id)
      .rows();
    const { ref } = row as unknown as { ref: string };

    expect(ref).toBe(ref.toLowerCase());
    expect(await verdict(users, 'unique', 'ref', ref)).toBe('fails');
    // SQLite stores the lower case of what is inserted, so the index would refuse this one too.
    expect(await verdict(users, 'unique', 'ref', ref.toUpperCase())).toBe('fails');
  });

  it('leave out the row being edited, and no other', async () => {
    const ignore = { ignore: ({ id }: { id: number }) => id };

    expect(await verdict(users, 'unique', 'email', 'ada@x.io', ignore, { id: 1 })).toBe('holds');
    expect(await verdict(users, 'unique', 'email', 'ada@x.io', ignore, { id: 2 })).toBe('fails');
    // Rows 1 and 4 have this name.
    expect(await verdict(users, 'unique', 'name', 'ada', ignore, { id: 1 })).toBe('fails');
    expect(await verdict(users, 'unique', 'name', 'ada', ignore, {})).toBe('fails');
    // A row with NULL in the ignored column is another one.
    expect(await verdict(users, 'unique', 'name', 'cid', { ignore: () => 36, ignoreColumn: 'age' })).toBe('fails');
    await expect(
      verdict(users, 'unique', 'email', 'ada@x.io', {
        ignore: () => {
          throw new Error('gone');
        },
      }),
    ).resolves.toMatchObject({ message: 'gone' });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('refuses %s as ignore', async (ignored) => {
    await expect(verdict(users, 'unique', 'email', 'ada@x.io', { ignore: () => ignored })).resolves.toMatchObject({
      message: 'The ignore of r.…unique() is no value of a column, so the query was not sent.',
    });
  });

  it('take a value for taken when a full read of ignored rows may hide one that counts', async () => {
    const crews = await freshConnections(driver);

    class Sailors extends Repository<'sailors', CrewTables> {
      static table = 'sailors' as const;
    }

    try {
      await new Migrator({ modules: crewModules(driver), root: '/' } as unknown as Application, crews.connections).migrate();
      const db = crews.connections.get<any>();

      await seedCrews(db, driver);
      // As many rows of the ignored crew as one read gives, and behind them one of another crew with the same share.
      await db
        .insertInto('sailors')
        .values([
          ...Array.from({ length: 50 }, (_, i) => ({ id: 100 + i, crew_id: 1, name: `n${i}`, pin: 'p', share: '3.00' })),
          { id: 200, crew_id: 2, name: 'last', pin: 'p', share: '3.00' },
        ])
        .execute();
      expect(
        await verdict(new Sailors(crews.connections), 'unique', 'share', '3.00', { ignore: () => 1, ignoreColumn: 'crew_id' }),
      ).toBe('fails');
    } finally {
      await crews.close();
    }
  });

  it('count the rows where() leaves, within those of the repository', async () => {
    class Named extends Users {
      override query() {
        return super.query().where((u) => u.name.eq('bob'));
      }
    }
    const named = new Named(connections);
    const where = { where: (query: any, { age }: { age: number }) => query.where((u: any) => u.age.eq(age)) };

    expect(await verdict(users, 'exists', 'email', 'ada@x.io', where, { age: 36 })).toBe('holds');
    expect(await verdict(users, 'exists', 'email', 'ada@x.io', where, { age: 0 })).toBe('fails');
    expect(await verdict(users, 'unique', 'email', 'ada@x.io', where, { age: 0 })).toBe('holds');
    expect(await verdict(named, 'exists', 'email', 'ada@x.io')).toBe('fails');
    expect(await verdict(named, 'exists', 'name', 'bob')).toBe('holds');
  });

  it.each([
    ['nothing', () => undefined, 'The callback of r.…exists() has to return the query it was given. It returned nothing.'],
    ['a promise', async () => 1, 'The where of exists() returned a Promise'],
    ['another query', () => users.query(), 'returns another query than the one it was given'],
    ['true', () => true, 'It returned boolean'],
    ['a limit', (query: any) => query.limit(0), 'and it has limit()'],
    ['an aggregate', (query: any) => query.select((_u: any, fn: any) => ({ n: fn.count() })), 'and it has an aggregate'],
  ])('refuse a where() that gives %s', async (_name, where, message) => {
    log = [];
    expect(await verdict(users, 'exists', 'email', 'ada@x.io', { where })).toMatchObject({
      error: 'TypeError',
      message: expect.stringContaining(message) as string,
    });
    expect(log).toEqual([]);
  });

  it('refuse a secret column and one that is not there, without the value', async () => {
    for (const kind of ['unique', 'exists'] as const)
      for (const [column, message] of [
        ['token', `r.…${kind}() compares columns of twin_users that are not secret — token is a secret column.`],
        ['nope', `r.…${kind}() compares columns of twin_users that are not secret — nope is not a column of it.`],
        [
          'twin_posts.id',
          `r.…${kind}() compares columns of twin_users that are not secret — twin_posts.id is not a column of it.`,
        ],
      ] as const) {
        log = [];
        const answer = (await verdict(users, kind, column, SECRET)) as { message: string };

        expect(answer.message).toContain(message);
        expect(JSON.stringify([answer, log])).not.toContain(SECRET);
        expect(log).toEqual([]);
      }

    expect(await verdict(users, 'unique', 'name', 'ada', { ignore: () => SECRET, ignoreColumn: 'token' })).toMatchObject({
      message: expect.stringContaining('token is a secret column') as string,
    });
  });

  it('take a list or an object of a request for no value of a column, and send nothing for it', async () => {
    for (const value of [[], ['ada'], ['ada', 'bob'], {}, { a: 1 }, { toString: () => 'ada' }, new Date(Number.NaN)])
      for (const column of ['name', 'id', 'data']) {
        log = [];
        expect(await verdict(users, 'unique', column, value)).toBe('fails');
        expect(await verdict(users, 'exists', column, value)).toBe('fails');
        expect(log).toEqual([]);
      }
  });

  it('refuse a JSON column, and send nothing', async () => {
    for (const kind of ['unique', 'exists'] as const) {
      log = [];
      expect(await verdict(users, kind, 'data', '{"a":1}')).toMatchObject({
        error: driver === 'mysql' && kind === 'exists' ? 'Error' : 'TypeError',
      });
      expect(log).toEqual([]);
    }
  });

  it('are not answered by a method of the app', async () => {
    class Own extends Users {
      findValues() {
        return [];
      }

      holdsValue() {
        return true;
      }
    }
    expect(await verdict(new Own(connections), 'unique', 'email', 'ada@x.io')).toBe('fails');
  });

  // What a request can hold, for a column of every class.
  const hostile: readonly unknown[] = [
    '',
    ' ',
    '0',
    '00',
    '1',
    '01',
    ' 1',
    '1 ',
    '1abc',
    '1.0',
    '1e0',
    '+1',
    '-1',
    '0x1',
    1,
    1.5,
    0,
    -0,
    NaN,
    Infinity,
    1n,
    2n ** 53n + 1n,
    2 ** 53,
    '9007199254740991',
    '9007199254740992',
    '9007199254740993',
    9007199254740991,
    '900719925474099',
    '900719925474099.0',
    true,
    false,
    'true',
    '12.50',
    '12.5',
    '12.500',
    12.5,
    '012.5',
    '12345678901.1234',
    '12345678901.12340',
    '-3.25',
    '99999999.99',
    'ada',
    'ADA',
    'Ada',
    'ada ',
    '\u00e1da',
    'ad\u0061',
    'ada\u0000',
    'ada@x.io',
    'ADA@X.IO',
    'bob',
    "' or 1=1 --",
    '%',
    'a_a',
    '\ud800',
    'x'.repeat(100_000),
    '019a0000-0000-7000-8000-00000000000a',
    '019A0000-0000-7000-8000-00000000000A',
    '{019a0000-0000-7000-8000-00000000000a}',
    '019a000000007000800000000000000a',
    '019a0000-0000-7000-8000-00000000000B',
    '019a0000-0000-7000-8000-00000000000b',
    '2026-10-01T12:00:00.000Z',
    '2026-10-01 12:00:00',
    '2026-10-01',
    '2026-02-30',
    '0000-00-00',
    new Date('2026-10-01T12:00:00Z'),
    new Date(NaN),
    '1815-12-10',
    '2000-02-29',
    new Uint8Array([1, 2]),
    new Uint8Array(),
    Buffer.from([0, 255, 92, 34]),
    '\u0001\u0002',
    [],
    ['ada'],
    ['ada', 'bob'],
    [[1]],
    {},
    { a: 1 },
    { toString: () => 'ada' },
    null,
    new Map(),
    new Set(['ada']),
    /a/,
    () => 1,
    Symbol('a'),
  ];
  const columns = [
    'id',
    'name',
    'email',
    'age',
    'active',
    'price',
    'wide',
    'whole',
    'big',
    'ratio',
    'seen_at',
    'born_on',
    'ref',
    'raw',
    'data',
  ];

  /** What is stricter here: no column holds these, a JSON column is not compared, and SQLite stores a UUID in lower case. */
  const stricter = (column: string, value: unknown) =>
    column === 'data' ||
    ['symbol', 'function'].includes(typeof value) ||
    (typeof value === 'object' && !(value instanceof Date && !Number.isNaN(value.getTime())) && !(value instanceof Uint8Array)) ||
    (driver === 'sqlite' && column === 'ref');

  it.each(columns)('judge every value of a request for %s as the other class, or stricter', async (column) => {
    for (const kind of ['unique', 'exists'] as const)
      for (const value of hostile) {
        const mine = await verdict(users, kind, column, value);
        const theirs = await verdict(old, kind, column, value);
        const label = `${kind} of ${typeof value} ${String(typeof value === 'symbol' ? 'a' : value).slice(0, 60)}`;

        if (stricter(column, value) && (value !== null || column === 'data'))
          expect([mine === 'holds' && theirs !== 'holds', label]).toEqual([false, label]);
        else if (typeof theirs === 'string') expect([mine, label]).toEqual([theirs, label]);
        else expect([typeof mine, label]).toEqual(['object', label]);
      }
  });
});
