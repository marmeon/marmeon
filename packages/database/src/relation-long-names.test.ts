import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGSQL_URL, freshConnections } from './__fixtures__/databases.ts';
import { pgSelfAlias, samePgName } from './pg-names.ts';
import { selfAlias } from './relations.ts';
import { sql, type Kysely } from 'kysely';
import type { Connections } from './index.ts';

// The Postgres cases run in `pnpm test:pgsql`, which sets MARMEON_TEST_PGSQL_URL.

describe('the name of the related side of a table to itself', () => {
  const long = 'x'.repeat(63);
  const umlauts = `${'ä'.repeat(31)}ab`;

  it('keeps its number where Postgres cuts names at 63 bytes, the others keep the whole name', () => {
    expect(selfAlias('categories', 1, 'pgsql', 'UTF8')).toBe('categories__1');
    expect(selfAlias(long, 12, 'pgsql', 'UTF8')).toBe(`${'x'.repeat(59)}__12`);
    expect(new TextEncoder().encode(selfAlias(umlauts, 3, 'pgsql', 'UTF8')).length).toBeLessThanOrEqual(63);
    expect(selfAlias(umlauts, 3, 'pgsql', 'UTF8').endsWith('__3')).toBe(true);
    expect(selfAlias(long, 1, 'mysql')).toBe(`${long}__1`);
    expect(selfAlias(long, 1, 'sqlite')).toBe(`${long}__1`);
  });
});

describe.runIf(PGSQL_URL !== undefined)('relations whose names Postgres cuts at 63 bytes', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  const names = { ascii: 'a'.repeat(63), umlauts: `${'ä'.repeat(31)}a` };

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('pgsql', { managed: false }));
    db = connections.get<any>();
    for (const name of Object.values(names)) {
      await sql`create table ${sql.id(name)} (id integer primary key, parent_id integer)`.execute(db);
      await sql`insert into ${sql.id(name)} values (1, null), (2, 1), (3, 1)`.execute(db);
    }

    await sql`create table owners (id integer primary key)`.execute(db);
    await sql`create table owned (id integer primary key, owner_id integer)`.execute(db);
    await sql`insert into owners values (1), (2)`.execute(db);
    await sql`insert into owned values (10, 1)`.execute(db);
  });
  afterAll(() => close());

  it.each(Object.entries(names))('loads the rows of a table of %s that names itself, 63 bytes long', async (_, name) => {
    const rows = await db
      .selectFrom(name)
      .select(`${name}.id`)
      .withRelation('kids', { table: name, foreignKey: 'parent_id' }, (q: any) => q.select(`${name}.id`).orderBy(`${name}.id`))
      .orderBy(`${name}.id`)
      .execute();

    expect(rows).toEqual([
      { id: 1, kids: [{ id: 2 }, { id: 3 }] },
      { id: 2, kids: [] },
      { id: 3, kids: [] },
    ]);
  });

  it('refuses a join whose alias Postgres cuts to the name of the outer table', async () => {
    const outer = 'o'.repeat(63);
    const join = (q: any) => q.innerJoin(`owners as ${outer}z`, `${outer}z.id`, 'owned.owner_id').select('owned.id');

    await expect(
      db
        .selectFrom(`owners as ${outer}`)
        .select(`${outer}.id`)
        .withRelation('owned', { table: 'owned', foreignKey: 'owner_id' }, join)
        .execute(),
    ).rejects.toThrow(/the name of the table it is loaded for/);
  });

  it('refuses a raw name that Postgres cuts to the name of the outer table', async () => {
    const outer = 'o'.repeat(63);
    const relation = (join: (q: any) => any) =>
      db
        .selectFrom(`owners as ${outer}`)
        .select(`${outer}.id`)
        .withRelation('owned', { table: 'owned', foreignKey: 'owner_id' }, (q: any) => join(q).select('owned.id'))
        .execute();
    const aliased = (q: any) => q.innerJoin(sql`(select 1 as id)`.as(sql.raw(`${outer}z`)) as any, (on: any) => on.onTrue());
    const written = (q: any) => q.innerJoin(sql.raw(`(select 1 as id) as ${outer}zz`) as any, (on: any) => on.onTrue());

    await expect(relation(aliased)).rejects.toThrow(/joins raw SQL that may name the table it is loaded for/);
    await expect(relation(written)).rejects.toThrow(/joins raw SQL that may name the table it is loaded for/);
    const other = (q: any) =>
      q.innerJoin(sql`(select 1 as id)`.as(sql.raw(`z${'o'.repeat(62)}`)) as any, (on: any) => on.onTrue());

    expect(await relation(other)).toHaveLength(2);
  });

  it('cuts a raw name before it folds it: a letter that folds to fewer bytes does not hide the cut', async () => {
    const kelvin = '\u212a'.repeat(21);
    const aliased = (q: any) =>
      q.innerJoin(sql`(select 1 as id)`.as(sql.raw(`${kelvin}x`)) as any, (on: any) => on.onTrue()).select('owned.id');

    await expect(
      db
        .selectFrom(`owners as ${kelvin}`)
        .select(`${kelvin}.id`)
        .withRelation('owned', { table: 'owned', foreignKey: 'owner_id' }, aliased)
        .execute(),
    ).rejects.toThrow(/joins raw SQL that may name the table it is loaded for/);
  });

  it('keeps loading when the alias differs within the 63 bytes', async () => {
    const outer = 'o'.repeat(63);
    const join = (q: any) =>
      q.innerJoin(`owners as z${'o'.repeat(62)}`, `z${'o'.repeat(62)}.id`, 'owned.owner_id').select('owned.id');
    const rows = await db
      .selectFrom(`owners as ${outer}`)
      .select(`${outer}.id`)
      .withRelation('owned', { table: 'owned', foreignKey: 'owner_id' }, join)
      .orderBy(`${outer}.id`)
      .execute();

    expect(rows).toEqual([
      { id: 1, owned: [{ id: 10 }] },
      { id: 2, owned: [] },
    ]);
  });
});

describe('names as the encoding of the database cuts them', () => {
  const umlauts = (count: number, last: string) => `${'\u00e4'.repeat(count)}${last}`;

  it('tells names apart by the bytes the encoding keeps: two letters of one byte each in LATIN1, two or three in UTF8 and EUC_JP', () => {
    // 32 letters and one more: 65 bytes in UTF8 (cut at 31 letters), 33 in LATIN1 (not cut).
    expect(samePgName(umlauts(32, 'a'), umlauts(32, 'b'), 'UTF8')).toBe(true);
    expect(samePgName(umlauts(32, 'a'), umlauts(32, 'b'), 'LATIN1')).toBe(false);
    expect(samePgName(umlauts(32, 'a'), umlauts(32, 'a'), 'LATIN1')).toBe(true);
    // 21 letters of three bytes in EUC_JP are 63 bytes, so the letter after them is cut; in UTF8 the name is 43 bytes and whole.
    expect(samePgName(umlauts(21, 'a'), umlauts(21, 'b'), 'UTF8')).toBe(false);
    expect(samePgName(umlauts(21, 'a'), umlauts(21, 'b'), 'EUC_JP')).toBe(true);
    expect(samePgName('abc', 'abd', 'EUC_JP')).toBe(false);
  });

  it('takes the longest letters when it does not know the encoding, so it never keeps apart what some encoding keeps together', () => {
    expect(samePgName(umlauts(16, 'a'), umlauts(16, 'b'), undefined)).toBe(true);
    expect(samePgName('o'.repeat(40), `z${'o'.repeat(39)}`, undefined)).toBe(false);
    expect(samePgName('o'.repeat(40), 'o'.repeat(40), undefined)).toBe(true);
    expect(samePgName('abc', 'abd', undefined)).toBe(false);
    expect(samePgName('Kk', 'kK', 'UTF8', true)).toBe(true);
  });

  it.each(['UTF8', 'LATIN1', 'EUC_JP', 'WIN1252', 'SQL_ASCII', undefined])(
    'gives a self-relation an alias of at most 63 bytes in every encoding, with its number whole (%s)',
    (encoding) => {
      const alias = pgSelfAlias(umlauts(40, 'x'), '__12', encoding);

      expect(alias.endsWith('__12')).toBe(true);
      const longest =
        encoding === 'EUC_JP' ? 3 : encoding === undefined ? 4 : encoding === 'LATIN1' || encoding === 'WIN1252' ? 1 : 2;

      expect([...alias].reduce((sum, letter) => sum + (letter.codePointAt(0)! < 128 ? 1 : longest), 0)).toBeLessThanOrEqual(63);
      expect(samePgName(alias, umlauts(40, 'x'), encoding)).toBe(false);
    },
  );
});

describe.runIf(PGSQL_URL !== undefined).each(['LATIN1', 'EUC_JP'] as const)('relations in a %s database', (encoding) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  const umlauts = (count: number, last = '') => `${'\u00e4'.repeat(count)}${last}`;
  // 21 letters are 63 bytes in EUC_JP and 42 in UTF8; 31 are 31 bytes in LATIN1 and 62 in UTF8.
  const table = umlauts(encoding === 'EUC_JP' ? 21 : 31);

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('pgsql', { managed: false, encoding }));
    db = connections.get<any>();
    await sql`create table ${sql.id(table)} (id integer primary key, parent_id integer)`.execute(db);
    await sql`insert into ${sql.id(table)} values (1, null), (2, 1), (3, 1)`.execute(db);
    await sql`create table owners (id integer primary key)`.execute(db);
    await sql`create table owned (id integer primary key, owner_id integer)`.execute(db);
    await sql`insert into owners values (1), (2)`.execute(db);
    await sql`insert into owned values (10, 1)`.execute(db);
  });
  afterAll(() => close());

  const owned = (outer: string, joined: string) =>
    db
      .selectFrom(`owners as ${outer}`)
      .select(`${outer}.id`)
      .withRelation('owned', { table: 'owned', foreignKey: 'owner_id' }, (q: any) =>
        q.innerJoin(`owners as ${joined}`, `${joined}.id`, 'owned.owner_id').select('owned.id'),
      )
      .orderBy(`${outer}.id`)
      .execute();

  it('learns the encoding of the database', async () => {
    await db.selectFrom('owners').select('id').execute();
    expect(connections.metadata().serverEncoding).toBe(encoding);
  });

  it('loads the rows of a table that names itself, whose alias the server keeps whole', async () => {
    const rows = await db
      .selectFrom(table)
      .select(`${table}.id`)
      .withRelation('kids', { table, foreignKey: 'parent_id' }, (q: any) => q.select(`${table}.id`).orderBy(`${table}.id`))
      .orderBy(`${table}.id`)
      .execute();

    expect(rows).toEqual([
      { id: 1, kids: [{ id: 2 }, { id: 3 }] },
      { id: 2, kids: [] },
      { id: 3, kids: [] },
    ]);
  });

  it('keeps loading when the names differ where the server keeps them', async () => {
    expect(await owned('ab', 'cd')).toEqual([
      { id: 1, owned: [{ id: 10 }] },
      { id: 2, owned: [] },
    ]);
    expect(await owned('o'.repeat(40), `z${'o'.repeat(39)}`)).toHaveLength(2);
  });

  if (encoding === 'EUC_JP') {
    it('refuses a join whose name the server cuts to the name of the outer table: 21 letters are 63 bytes, the next is gone', async () => {
      await expect(owned(umlauts(21, 'a'), umlauts(21, 'b'))).rejects.toThrow(/the name of the table it is loaded for/);
    });
  } else {
    // 32 letters and one more are 33 bytes here (65 in UTF8): the server keeps both names whole, so they stay two.
    it('loads the relation when names of 33 bytes differ in the last one', async () => {
      expect(await owned(umlauts(32, 'a'), umlauts(32, 'b'))).toEqual([
        { id: 1, owned: [{ id: 10 }] },
        { id: 2, owned: [] },
      ]);
    });
  }
});
