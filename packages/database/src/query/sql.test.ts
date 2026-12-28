import { TransactionFinishedError } from '@marmeon/core';
import { sql as kyselySql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import type { Driver } from '../schema/blueprint.ts';
import { authors } from './__fixtures__/authors.ts';
import type { TwinTables } from './__fixtures__/twins.ts';
import { sql } from './builder.ts';
import { databaseOf } from './database.ts';
import { checkSql, isPosition, joined, writesRows } from './sql.ts';

// The cases on Postgres and MySQL run in `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and
// MARMEON_TEST_MYSQL_URL.

const ALL: readonly Driver[] = ['sqlite', 'pgsql', 'mysql'];
/** What a tag function gets, for a text that is built here. */
const tag = (...texts: string[]) =>
  Object.freeze(
    Object.defineProperty([...texts], 'raw', { value: Object.freeze([...texts]) }),
  ) as unknown as TemplateStringsArray;

describe('the text of sql`…`', () => {
  const check =
    (driver: Driver, ...texts: string[]) =>
    () =>
      checkSql(texts, driver);
  const PARAMETER = 'where the database reads a parameter or a quote';
  const COMMENT = 'inside a comment, which would swallow what follows';
  const refused: [what: string, texts: string[], message: string, on?: readonly Driver[]][] = [
    ['a part in quotes', [`name = '`, `'`], 'Part 1 of sql`…` stands inside quotes'],
    ['the second part in quotes', ['', ` = '`, `'`], 'Part 2 of sql`…` stands inside quotes'],
    ['a part in a quoted name', ['"', '"'], 'Part 1 of sql`…` stands inside quotes'],
    ['a part in a name in backticks', ['`', '`'], 'stands inside quotes', ['sqlite', 'mysql']],
    ['a part in a name in brackets', ['[', ']'], 'stands inside quotes', ['sqlite']],
    ['a part in a line comment', ['1 -- ', ''], COMMENT],
    ['a part in a block comment', ['1 /* ', ' */'], COMMENT],
    ['a part in a comment to #', ['1 # ', '\n'], COMMENT, ['mysql']],
    ['a part behind dashes, which the space before it would make a comment', ['1 --', ''], COMMENT],
    ['quotes left open', [`name = 'x`], 'The text of sql`…` ends inside quotes'],
    ['a line comment at the end', ['1 -- x'], 'The text of sql`…` ends inside a comment'],
    ['a block comment left open', ['1 /* x'], 'The text of sql`…` ends inside a comment'],
    ['a nested comment left open', ['1 /* /* x */'], 'ends inside a comment', ['pgsql']],
    ['a comment MySQL may run', ['1 /*!80000 or 1 = 1 */'], 'has a `/*!` comment', ['mysql']],
    ['a backslash before a quote', [String.raw`name = 'it\'s'`], 'has a backslash before a quote'],
    ['a backslash at the end of a text', [String.raw`name like '%\' or 1 = 1`], 'has a backslash before a quote'],
    ['a second statement', ['1; drop table x'], 'holds a semicolon'],
    ['a semicolon at the end', ['select 1;'], 'holds a semicolon'],
    ['a bracket too many', ['1) or (1 = 1'], 'closes a bracket it did not open'],
    ['a bracket behind a carriage return, which ends the comment', ['1 -- x\r) or (1 = 1 \n'], 'closes a bracket', ['pgsql']],
    ['a bracket left open', ['(1'], 'leaves a bracket open'],
    ['a bracket that closes one of another kind of text', ['(', ` = ')'`], 'leaves a bracket open'],
    ['$1', ['id = $1'], PARAMETER],
    ['a dollar quote', ['$$a$$'], PARAMETER],
    ['a dollar quote with a tag', ['$x$a$x$'], PARAMETER],
    ['a dollar quote behind a number', ['1$$a$$'], PARAMETER],
    ['?', ['id = ?'], PARAMETER, ['sqlite', 'mysql']],
    ['?1', ['id = ?1'], PARAMETER, ['sqlite', 'mysql']],
    [':name', ['id = :name'], PARAMETER, ['sqlite']],
    ['@name', ['id = @name'], PARAMETER, ['sqlite']],
    ['nothing', [''], 'The text of sql`…` is empty'],
    ['a comment alone', [' /* x */ '], 'The text of sql`…` is empty'],
  ];

  it.each(refused)('refuses %s', (_, texts, message, on = ALL) => {
    for (const driver of on) expect(check(driver, ...texts), driver).toThrow(message);
  });

  const taken: [what: string, texts: string[], code: string, on?: readonly Driver[]][] = [
    ['two parts', ['', ' + ', ''], '  +   '],
    ['a doubled quote', [`name = 'it''s; ? -- $1 ('`], `name = ' `],
    ['a quoted name', ['"a;""b"'], `' `],
    ['a name in brackets, which holds a quote', [`[a'b]`], `' `, ['sqlite']],
    ['comments that end', ['1 -- a; (\n+ /* ? */ 2'], '1  +   2 '],
    ['dashes that are minus signs', ['1--1'], '1--1 ', ['mysql']],
    ['a nested comment', ['1 /* /* ; */ ; */'], '1   ', ['pgsql']],
    ['the operators of jsonb and a cast', ['a ? b ->> c::text @> d #> e'], 'a ? b ->> c::text @> d #> e ', ['pgsql']],
    ['a variable of the server', ['@@version'], '@@version ', ['mysql', 'pgsql']],
    ['a dollar in a name', ['a$1 + _$$'], 'a$1 + _$$ '],
  ];

  it.each(taken)('takes %s', (_, texts, code, on = ALL) => {
    for (const driver of on) expect(checkSql(texts, driver), driver).toBe(code);
  });

  // The databases read the white space of ASCII only: these are letters of a name to them.
  const OTHER_SPACES = [0xa0, 0xfeff, 0x2028].map((code) => String.fromCharCode(code));

  it('puts a space beside what JavaScript alone takes for white space', () => {
    for (const space of OTHER_SPACES) {
      expect(joined(`a${space}`, '?', `${space}b`)).toBe(' ? ');
      expect(isPosition(`1${space}`)).toBe(false);
    }
  });

  it('takes no name for a verb, whatever its letters', () => {
    for (const letter of [...OTHER_SPACES, String.fromCharCode(0xe9)]) {
      const name = `x${letter}delete`;

      expect(writesRows(`with ${name} as () select * from ${name}`), name).toBe(false);
      expect(writesRows(`with a as () select 1 as b${letter}delete`), name).toBe(false);
      expect(writesRows(`with ${name} as () delete from a`), name).toBe(true);
    }
  });

  it('tells a statement that writes rows from another', () => {
    const writes = (text: string) => writesRows(checkSql([text], 'sqlite'));
    const mark = String.fromCharCode(0xfeff);

    // SQLite reads a byte order mark in front of a word as a space.
    expect(writes(`${mark}insert into a values (1)`)).toBe(true);
    expect(writes(`${mark}${mark}with x as (select 1)${mark}delete from a`)).toBe(true);
    expect(writes(`with x${mark} as (select 1) select 1 as b${mark}delete`)).toBe(false);
    expect(isPosition(checkSql([`${mark}1`], 'sqlite'))).toBe(true);

    for (const text of [
      'insert into a values (1)',
      ' /* x */ Delete from a',
      'replace into a values (1)',
      'with b as (select 1) update a set b = 1',
    ])
      expect(writes(text), text).toBe(true);
    for (const text of ['create table a (b int)', 'select 1', `'insert'`, 'drop table a', 'pragma x'])
      expect(writes(text), text).toBe(false);
    for (const text of [
      'with b as (select 1) insert into a select * from b',
      'with recursive b(x) as (select 1), c as not materialized (select 2) delete from a',
      'with b as (select 1), replace as (select 2) select * from a',
      'with b as (select 1) select replace(x, 1, 2) from b',
      'with b as (select 1) select (1) as x from a for update',
      'with b as (delete from a returning *) select * from b',
      'with b as (select 1) (select 1)',
    ])
      expect(writes(text), text).toBe(text.includes(' insert ') || text.includes(') delete from'));
  });

  it('reads past the search and cycle clauses of Postgres, whose columns are named like verbs', () => {
    const behind = (clause: string, main: string) =>
      writesRows(checkSql([`with recursive x(n) as (select 1) ${clause} ${main}`], 'pgsql'));

    for (const word of ['a', 'values', 'delete', 'merge', 'insert', 'update', 'replace', 'select', 'table'])
      for (const clause of [
        `search depth first by ${word} set o`,
        `search breadth first by n, ${word} set ${word}`,
        `cycle ${word} set c using p`,
        `cycle n, ${word} set c to 'y' default 'n' using p`,
        `cycle ${word} set c to date '2020-01-01' default date '2020-01-02' using ${word}`,
        `cycle ${word} set c to interval '1' day default interval '2' day using ${word}`,
        `search depth first by ${word} set o cycle ${word} set c to true default false using p`,
        `search depth first by ${word} set o, y as (select 2)`,
        `cycle ${word} set c using p, y as (select 2)`,
      ]) {
        expect(behind(clause, 'select * from x'), clause).toBe(false);
        expect(behind(clause, 'insert into a select * from x'), clause).toBe(true);
        expect(behind(clause, 'delete from a'), clause).toBe(true);
      }
  });

  it('is written as a template, and nothing else is taken for one', () => {
    const call = sql as unknown as (...given: unknown[]) => unknown;
    const texts = ['1'];

    for (const given of [
      '1',
      ['1'],
      [],
      undefined,
      JSON.parse('{"0":"1","raw":["1"],"length":1}'),
      Object.assign([...texts], { raw: texts }),
      Object.freeze(texts),
      // Each lacks one thing that a tag gets.
      Object.freeze(Object.assign(['1'], { raw: Object.freeze(['1']) })),
      Object.defineProperty(['1'], 'raw', { value: Object.freeze(['1']) }),
      Object.freeze(Object.defineProperty(['1'], 'raw', { value: ['1'] })),
    ])
      expect(() => call(given)).toThrow('sql is a tag: write sql`…`, never sql(…).');
    expect(() => call(tag('a', 'b'))).toThrow('sql`…` got another number of parts than its text has places for.');
    expect(() => call(tag('a'), 1)).toThrow('another number of parts');
    // An escape JavaScript does not know has no text.
    expect(() => sql`\x`).toThrow('holds an escape sequence that JavaScript cannot read');
    expect(() => call(tag(`a${String.fromCharCode(0)}`))).toThrow('cannot hold NUL or half a surrogate pair');
  });

  it('refuses a part that is no value', () => {
    const part = (value: unknown) => () => sql`${value as never}`;

    expect(part(undefined)).toThrow('A part of sql`…` is undefined. Pass null for NULL');
    expect(part([1, 2])).toThrow('A part of sql`…` is one value, and this one is a list');
    expect(part(Number.NaN)).toThrow('NaN, infinite or an invalid Date');
    expect(part(new Date(Number.NaN))).toThrow('NaN, infinite or an invalid Date');
    expect(part(`a${String.fromCharCode(0)}`)).toThrow('a text with NUL');
    expect(part({ a: 1 })).toThrow('this one is something else. Pass JSON as its text.');
    expect(part(Symbol('a'))).toThrow('this one is something else');
    expect(part(kyselySql`1`)).toThrow('import `sql`, `Repository` and `Database` from the same entry point');
    // The other way round it is refused where Kysely asks the part for its node.
    expect(() => kyselySql`${sql`1`}`.toOperationNode()).toThrow(
      'import `sql`, `Repository` and `Database` from the same entry point',
    );
  });
});

describe.each(drivers)('SQL of the app, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let log: QueryEvent[];
  let stop: () => void;
  let db: ReturnType<typeof databaseOf<TwinTables>>;
  /** What a caller without types can write. */
  let untyped: any;
  const last = () => log.at(-1)!;
  const place = (index: number) => (driver === 'pgsql' ? `$${index}` : '?');
  const views = async () =>
    (
      await db
        .from('twin_posts')
        .orderBy((p) => p.id)
        .select((p) => ({ v: p.views }))
        .rows()
    ).map(({ v }) => v);

  beforeAll(async () => {
    ({ connections, close } = await authors(driver, 'sql'));
    db = databaseOf<TwinTables>(connections);
    untyped = db;
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  async function refuses(run: () => Promise<unknown>, message: string | RegExp): Promise<void> {
    log.length = 0;
    await expect(run()).rejects.toThrow(message);
    expect(log).toEqual([]);
  }

  describe('as a part of a query', () => {
    it('stands where a value does, and sends each value as a parameter', async () => {
      const evil = `x' or 1 = 1 --`;

      expect(
        await db
          .from('twin_users')
          .where((u) => sql<boolean>`lower(${u.name}) = ${'ada'} or ${u.name} = ${evil}`)
          .where((u) => u.id.lt(3))
          .orderBy((u) => sql`length(${u.name})`)
          .select((u) => ({ id: u.id, loud: sql<string>`upper(${u.name})` }))
          .rows(),
      ).toEqual([{ id: 1, loud: 'ADA' }]);
      expect(last().parameters).toEqual(['ada', evil, 3]);
      expect(last().sql).not.toContain('or 1 = 1 --');
      // In brackets of its own, so the condition beside it holds.
      expect(last().sql).toContain(` = ${place(2)}) and `);
    });

    it('is compared like what stands beside it', async () => {
      const found = async (where: (u: any) => any) =>
        (
          await db
            .from('twin_users')
            .where(where)
            .orderBy((u) => u.id)
            .select((u) => ({ id: u.id }))
            .rows()
        ).map(({ id }) => id);

      expect(await found((u) => sql`abs(${u.age})`.eq(36))).toEqual([1, 4]);
      expect(await found((u) => u.age.eq(sql`30 + 6`))).toEqual([1, 4]);
      expect(await found((u) => sql`${u.seen_at}`.gt(new Date('2026-10-02T00:00:00Z')))).toEqual([4]);
      expect(await found((u) => u.seen_at.eq(sql`${u.seen_at}`))).toEqual([1, 2, 4]);
      expect(await found((u) => sql<string>`${u.name}`.contains('B'))).toEqual([2]);
      expect(await found((u) => sql`${u.id}`.in([1, 3]))).toEqual([1, 3]);
      await refuses(
        () => found((u) => sql`${u.age}`.in([new Date(), 1])),
        'your SQL holds times and cannot be compared with a number',
      );
    });

    it('names itself where a query without select() is a part', () => {
      expect(() => sql`exists ${db.from({ p: 'twin_posts' }) as never}`).toThrow(
        'sql`…` takes a query that knows what it selects: call select() first.',
      );
    });

    it('binds a time, a boolean, a bigint and bytes as the driver takes them', async () => {
      const at = new Date('2026-01-02T03:04:05.000Z');
      const bytes = new Uint8Array([1, 2]);

      await db.rows(sql`select ${at} as a, ${true} as b, ${5n} as c, ${bytes} as d`);
      expect(last().parameters).toEqual([driver === 'mysql' ? at : '2026-01-02T03:04:05.000Z', true, 5n, bytes]);
      expect(last().parameters[3]).not.toBe(bytes);
    });

    it('gets the value beside what only JavaScript takes for white space', async () => {
      for (const code of [0xa0, 0xfeff, 0x2028]) {
        const after = `${String.fromCharCode(code)}x`;
        const [row] = await db.rows((sql as any)(tag('select ', after), 5));

        expect(Object.values(row as object).map(String), String(code)).toEqual(['5']);
      }
    });

    it('takes an expression, a query and another piece as parts', async () => {
      const posts = db.from('twin_posts').select((p) => ({ user_id: p.user_id }));
      const over = sql<boolean>`${2} > ${1}`;

      expect(
        await db
          .from('twin_users')
          .where((u) => sql<boolean>`${u.id} in ${posts} and ${over} and ${u.id.gt(0)}`)
          .orderBy((u) => u.id)
          .select((u) => ({ id: u.id }))
          .rows(),
      ).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it('keeps a value apart from the text beside it', async () => {
      // `$1` and `0` would be `$10`.
      await db
        .from('twin_users')
        .where((u) => sql<boolean>`${u.id} = ${1}0`)
        .rows()
        .catch(() => []);
      expect(last().sql).toContain(`${place(1)} 0`);
      await db
        .from('twin_users')
        .where((u) => sql<boolean>`${u.id} = 1${2}`)
        .rows()
        .catch(() => []);
      expect(last().sql).toContain(`1 ${place(1)}`);
    });

    it('is grouped by, sorted by and aggregated', async () => {
      const first = (p: any) => sql<string>`upper(${p.title})`;
      const average = (p: any) =>
        driver === 'mysql' ? sql<number>`cast(avg(${p.id}) as signed)` : sql<number>`cast(avg(${p.id}) as int)`;

      expect(
        await db
          .from({ p: 'twin_posts' })
          .groupBy(({ p }) => first(p))
          .orderBy(({ p }) => first(p), 'desc')
          .select(({ p }, fn) => ({
            title: first(p),
            n: fn.count(),
            most: fn.max(sql<number>`${p.views} + 1`),
            avg: average(p),
          }))
          .rows(),
      ).toEqual([
        { title: 'C', n: 1, most: 6, avg: 4 },
        { title: 'B', n: 2, most: 4, avg: driver === 'sqlite' ? 3 : 4 },
        { title: 'A', n: 2, most: 11, avg: 2 },
      ]);
    });

    it('gives what the driver gives', async () => {
      const [row] = await db
        .from('twin_users')
        .where((u) => u.id.eq(1))
        .select((u) => ({ on: sql`${u.age} > 30`, text: sql`'[1]'` }))
        .rows();

      // Two databases have no boolean, and nothing is guessed from the form of a text.
      expect(row).toEqual({ on: driver === 'pgsql' ? true : 1, text: '[1]' });
    });

    it('is refused where a database reads a position, and where the piece does not keep to itself', async () => {
      const users = () => untyped.from('twin_users').select((u: any) => ({ id: u.id }));

      await refuses(
        () =>
          users()
            .orderBy(() => sql`2`)
            .rows(),
        'orderBy() got SQL that is only a number',
      );
      await refuses(
        () =>
          users()
            .where(() => sql`1 = 1) or (1 = 1`)
            .rows(),
        'closes a bracket it did not open',
      );
      await refuses(
        () =>
          users()
            .where((u: any) => sql`${u.name} = '${'ada'}'`)
            .rows(),
        'Part 2 of sql`…` stands inside quotes',
      );
    });

    it('is not changed by what happens to the array of its texts', async () => {
      const texts = tag('lower(', ')');
      const piece = (name: any) => (sql as any)(texts, name);

      expect(() => ((texts as any)[1] = ') or 1 = 1')).toThrow(TypeError);
      expect(
        await db
          .from('twin_users')
          .where((u) => piece(u.name).eq('bob'))
          .select((u) => ({ id: u.id }))
          .rows(),
      ).toEqual([{ id: 2 }]);
    });

    it('refuses a secret column by itself, and reads one that is asked for', async () => {
      await refuses(
        () =>
          untyped
            .from('twin_users')
            .select((u: any) => ({ x: sql`upper(${u.token})` }))
            .rows(),
        '[marmeon:D9] twin_users.token',
      );
      await refuses(
        () =>
          untyped
            .from('twin_users')
            .where((u: any) => sql`${u.token} = 'kept'`)
            .rows(),
        '[marmeon:D9] twin_users.token',
      );
      await refuses(
        () =>
          untyped
            .from('twin_users')
            .orderBy((u: any) => sql`lower(${u.token.reveal()})`)
            .rows(),
        'this query sorts by it',
      );
      expect(
        await db
          .from('twin_users')
          .where((u) => u.id.eq(1))
          .select((u) => ({ x: sql<string>`upper(${u.token.reveal()})` }))
          .rows(),
      ).toEqual([{ x: 'KEPT' }]);
    });
  });

  describe('as a whole statement', () => {
    it('gives rows, the first row, and how many rows it wrote', async () => {
      const over = 3;

      expect(await db.rows(sql<{ id: number }>`select id from twin_posts where views > ${over} order by id`)).toEqual([
        { id: 1 },
        { id: 4 },
      ]);
      expect(await db.first(sql<{ id: number }>`select id from twin_posts where views > ${over} order by id`)).toEqual({ id: 1 });
      expect(await db.first(sql`select id from twin_posts where views > ${99}`)).toBeUndefined();
      expect(
        await db.run(
          sql`insert into twin_posts (id, user_id, title, views) values (${901}, ${null}, ${'x'}, ${1}), (${902}, ${null}, ${'y'}, ${1})`,
        ),
      ).toBe(2);
      expect(await db.run(sql`update twin_posts set views = views + ${1} where id > ${900}`)).toBe(2);
      expect(await db.run(sql`update twin_posts set views = views where id > ${900}`)).toBe(2);
      expect(await db.run(sql`delete from twin_posts where id > ${900}`)).toBe(2);
      expect(await db.run(sql`delete from twin_posts where id > ${900}`)).toBe(0);
    });

    it('gives a union, a common table expression and what a query of the builder is a part of', async () => {
      const busy = db
        .from('twin_posts')
        .where((p) => p.views.gt(4))
        .select((p) => ({ id: p.id, title: p.title }));

      expect(
        await db.rows(
          sql`select id from twin_posts where id = ${1} union all select id from twin_users where id = ${2} order by id`,
        ),
      ).toEqual([{ id: 1 }, { id: 2 }]);
      expect(await db.rows(sql`with busy as ${busy} select title from busy where id > ${1}`)).toEqual([{ title: 'c' }]);
      expect(await db.run(sql`insert into twin_posts (id, title, views) select id + ${900}, title, ${0} from ${busy} as b`)).toBe(
        2,
      );
      expect(
        await db
          .run(
            sql`delete from twin_posts where id in ${db
              .from('twin_posts')
              .where((p) => p.id.gt(900))
              .select((p) => ({ id: p.id }))}`,
          )
          .catch((error) => (driver === 'mysql' ? String(error) : Promise.reject(error))),
      ).toEqual(driver === 'mysql' ? expect.stringContaining("can't specify target table") : 2);
      await db.run(sql`delete from twin_posts where id > ${900}`);
    });

    it('gives rows as a raw query does: on SQLite by the declared type, or by the form of what has none', async () => {
      expect(await db.rows(sql`select active, '[1]' as text from twin_users where id = ${1}`)).toEqual([
        { active: true, text: driver === 'sqlite' ? [1] : '[1]' },
      ]);
    });

    it('counts a common table expression by the statement behind it', async () => {
      const busy = () =>
        db
          .from('twin_posts')
          .where((p) => p.views.gt(4))
          .select((p) => ({ id: p.id }));

      expect(await db.run(sql`update twin_posts set views = views where id < ${3}`)).toBe(2);
      expect(await db.run(sql`with busy as ${busy()} select id from busy`)).toBe(0);
      expect(await db.run(sql`with busy as ${busy()} select replace('a', 'a', 'b') as x from busy`)).toBe(0);
      expect(
        await db.run(
          sql`with ids as (select id from twin_posts where id < ${3}) update twin_posts set views = views where id in (select id from ids)`,
        ),
      ).toBe(2);
      expect(await db.run(sql`with ids as (select 999 as id) delete from twin_posts where id in (select id from ids)`)).toBe(0);
      if (driver !== 'mysql') {
        expect(
          await db.run(
            sql`with made as (select 911 as id) insert into twin_posts (id, title, views) select id, 'x', 0 from made`,
          ),
        ).toBe(1);
        expect(await db.run(sql`with ids as (select 911 as id) delete from twin_posts where id in (select id from ids)`)).toBe(1);
      }
    });

    it.runIf(driver !== 'mysql')('counts the rows of a write that returns them', async () => {
      expect(await db.run(sql`update twin_posts set views = views where id < ${3} returning id`)).toBe(2);
    });

    it('answers 0 for what writes no rows, also right after a write', async () => {
      expect(await db.run(sql`update twin_posts set views = views where id < ${3}`)).toBe(2);
      expect(await db.run(sql`create table sql_made (id integer)`)).toBe(0);
      expect(await db.run(sql`insert into sql_made values (${1}), (${2}), (${3})`)).toBe(3);
      expect(await db.run(sql`drop table sql_made`)).toBe(0);
    });

    it('is seen as a schema change, so that the next query knows the table', async () => {
      const theirs = await freshConnections(driver, { managed: false });

      try {
        const other = databaseOf<{ made: { id: number } }>(theirs.connections);

        // The schema is known before, without the table.
        await other.rows(sql`select 1 as one`);
        await expect(other.from('made').rows()).rejects.toThrow('made');
        await other.run(sql`create table made (id integer)`);
        expect(await other.from('made').rows()).toEqual([]);
      } finally {
        await theirs.close();
      }
    });

    it('runs in the open transaction, and not after it', async () => {
      const before = await views();
      let kept: ReturnType<typeof databaseOf<TwinTables>> | undefined;

      await expect(
        connections.transaction(async (trx) => {
          kept = databaseOf<TwinTables>(trx as never);
          expect(await db.run(sql`update twin_posts set views = ${77}`)).toBe(5);
          expect(await kept.run(sql`update twin_posts set views = ${78}`)).toBe(5);
          expect(await views()).toEqual([78, 78, 78, 78, 78]);
          throw new Error('back');
        }),
      ).rejects.toThrow('back');
      expect(await views()).toEqual(before);
      log.length = 0;
      await expect(kept!.run(sql`update twin_posts set views = ${79}`)).rejects.toBeInstanceOf(TransactionFinishedError);
      expect(log).toEqual([]);
      await expect(kept!.rows(sql`select 1 as one`)).rejects.toBeInstanceOf(TransactionFinishedError);
    });

    it('is taken back with its transaction, whatever kind of statement it is', async () => {
      const before = await views();
      const busy = db
        .from('twin_posts')
        .where((p) => p.views.gt(4))
        .select((p) => ({ id: p.id, title: p.title }));

      await expect(
        connections.transaction(async () => {
          expect(
            await db.run(sql`insert into twin_posts (id, title, views) select id + ${900}, title, ${0} from ${busy} as b`),
          ).toBe(2);
          expect(
            await db.rows(
              sql`select id from twin_posts where id = ${901} union all select id from twin_posts where id = ${904} order by id`,
            ),
          ).toEqual([{ id: 901 }, { id: 904 }]);
          expect(
            await db.rows(sql`with made as (select id from twin_posts where id > ${900}) select count(*) as n from made`),
          ).toEqual([{ n: driver === 'pgsql' ? expect.anything() : 2 }]);
          throw new Error('back');
        }),
      ).rejects.toThrow('back');
      expect(await views()).toEqual(before);
    });

    it('refuses what is no whole statement of its own', async () => {
      const takes = 'takes a whole statement in sql`…` of `@marmeon/database/query`.';

      await refuses(() => untyped.rows('select 1'), `rows() ${takes}`);
      await refuses(() => untyped.first(undefined), `first() ${takes}`);
      await refuses(() => untyped.run(['delete from twin_posts']), `run() ${takes}`);
      await refuses(
        () => untyped.rows(kyselySql`select 1`),
        'import `sql`, `Repository` and `Database` from the same entry point',
      );
      await refuses(() => untyped.rows(db.from('twin_posts')), 'A query cannot be used as a value');
      await refuses(() => db.rows(sql`select 1 as a; select 2 as a`), 'holds a semicolon');
      let column: any;

      untyped.from('twin_users').where((u: any) => ((column = u.id), u.id.eq(1)));
      await refuses(() => db.rows(sql`select ${column} from twin_users`), 'belongs to a source that is not part of this query');
    });

    it('does not read its text for secret columns', async () => {
      // What the page says: only a column named through the builder is checked.
      expect(await db.rows(sql`select token from twin_users where id = ${1}`)).toEqual([{ token: 'kept' }]);
      await refuses(
        () => untyped.rows(sql`select * from ${untyped.from('twin_users').select((u: any) => ({ t: u.token }))} as s`),
        '[marmeon:D9] twin_users.token',
      );
    });
  });
});
