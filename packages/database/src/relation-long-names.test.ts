import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGSQL_URL, freshConnections } from './__fixtures__/databases.ts';
import { selfAlias } from './relations.ts';
import { sql, type Kysely } from 'kysely';
import type { Connections } from './index.ts';

// The Postgres cases run in `pnpm test:pgsql`, which sets MARMEON_TEST_PGSQL_URL.

describe('the name of the related side of a table to itself', () => {
  const long = 'x'.repeat(63);
  const umlauts = `${'ä'.repeat(31)}ab`;

  it('keeps its number where Postgres cuts names at 63 bytes, the others keep the whole name', () => {
    expect(selfAlias('categories', 1, 'pgsql')).toBe('categories__1');
    expect(selfAlias(long, 12, 'pgsql')).toBe(`${'x'.repeat(59)}__12`);
    expect(new TextEncoder().encode(selfAlias(umlauts, 3, 'pgsql')).length).toBeLessThanOrEqual(63);
    expect(selfAlias(umlauts, 3, 'pgsql').endsWith('__3')).toBe(true);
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
      db.selectFrom(`owners as ${outer}`).select(`${outer}.id`).withRelation('owned', { table: 'owned', foreignKey: 'owner_id' }, join).execute(),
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
    const other = (q: any) => q.innerJoin(sql`(select 1 as id)`.as(sql.raw(`z${'o'.repeat(62)}`)) as any, (on: any) => on.onTrue());
    expect(await relation(other)).toHaveLength(2);
  });

  it('cuts a raw name before it folds it: a letter that folds to fewer bytes does not hide the cut', async () => {
    const kelvin = '\u212a'.repeat(21);
    const aliased = (q: any) => q.innerJoin(sql`(select 1 as id)`.as(sql.raw(`${kelvin}x`)) as any, (on: any) => on.onTrue()).select('owned.id');
    await expect(
      db.selectFrom(`owners as ${kelvin}`).select(`${kelvin}.id`).withRelation('owned', { table: 'owned', foreignKey: 'owner_id' }, aliased).execute(),
    ).rejects.toThrow(/joins raw SQL that may name the table it is loaded for/);
  });

  it('keeps loading when the alias differs within the 63 bytes', async () => {
    const outer = 'o'.repeat(63);
    const join = (q: any) => q.innerJoin(`owners as z${'o'.repeat(62)}`, `z${'o'.repeat(62)}.id`, 'owned.owner_id').select('owned.id');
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
