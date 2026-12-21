import type { Application, ModuleDefinition } from '@marmeon/core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { drivers, freshConnections, otherDrivers, type TestDriver } from '../__fixtures__/databases.ts';
import { Migrator, type Connections } from '../index.ts';
import { Blueprint } from './blueprint.ts';
import { planOf } from './plan.ts';

// MySQL runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

const modules: ModuleDefinition[] = [
  { name: 'ddl', migrations: new URL('../__fixtures__/migrations/ddl/descending-indexes/', import.meta.url) },
];

/** Index → its columns in order, a descending one as `column desc`, as the database holds them. The primary key is left out. */
async function indexColumns(connections: Connections, driver: TestDriver, table: string): Promise<Record<string, string[]>> {
  const db = connections.get();
  const rows = (
    driver === 'sqlite'
      ? await sql<{ index_name: string; column_name: string; descending: number }>`
          select i.name as index_name, x.name as column_name, x."desc" as descending
          from pragma_index_list(${table}) i join pragma_index_xinfo(i.name) x
          where x.key = 1 order by i.name, x.seqno`.execute(db)
      : driver === 'pgsql'
        ? await sql<{ index_name: string; column_name: string; descending: boolean }>`
          select i.relname::text as index_name, a.attname::text as column_name, (x.indoption[k.o - 1] & 1) = 1 as descending
          from pg_catalog.pg_index x join pg_catalog.pg_class i on i.oid = x.indexrelid join pg_catalog.pg_class t on t.oid = x.indrelid
          cross join pg_catalog.unnest(x.indkey) with ordinality k(n, o) join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum = k.n
          where t.relname = ${table} and not x.indisprimary order by i.relname, k.o`.execute(db)
        : await sql<{ index_name: string; column_name: string; descending: number }>`
          select index_name as index_name, column_name as column_name, collation = 'D' as descending
          from information_schema.statistics where table_schema = database() and table_name = ${table} and index_name <> 'PRIMARY'
          order by index_name, seq_in_index`.execute(db)
  ).rows;
  const found: Record<string, string[]> = {};

  for (const row of rows) {
    const descending = row.descending === true || Number(row.descending) === 1;

    (found[row.index_name] ??= []).push(descending ? `${row.column_name} desc` : row.column_name);
  }

  return found;
}

describe.each(drivers)('an index with descending columns on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let migrator: Migrator;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    migrator = new Migrator(
      { modules, root: workspaceTempDir('marmeon-descending-indexes-') } as unknown as Application,
      connections,
    );
    await migrator.migrate();
  });
  afterAll(() => close());

  it('is created with the direction of each column, also after a column of it was renamed', async () => {
    expect(await indexColumns(connections, driver, 'ddl_entries')).toEqual({
      ddl_entries_form_id_created_at_id_index: ['form_id', 'created_at desc', 'id desc'],
      ddl_entries_mixed: ['form_id desc', 'heading'],
      ddl_entries_title_desc: ['form_id', 'heading desc'],
    });
  });

  it('sorts a column with a dot or a direction in its name descending as that one column', async () => {
    expect(await indexColumns(connections, driver, 'ddl_odd_names')).toEqual({
      ddl_odd_names_listing: ['meta.rank desc', 'rank asc desc'],
    });
  });

  it('is in the projection with its descending columns in the order of the index, renamed with the column', async () => {
    const table = (await migrator.projection()).tables.get('ddl_entries')!;

    expect([...table.indexes].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      {
        name: 'ddl_entries_form_id_created_at_id_index',
        columns: ['form_id', 'created_at', 'id'],
        unique: false,
        descending: ['created_at', 'id'],
      },
      { name: 'ddl_entries_mixed', columns: ['form_id', 'heading'], unique: false, descending: ['form_id'] },
      { name: 'ddl_entries_title_desc', columns: ['form_id', 'heading'], unique: true, descending: ['heading'] },
    ]);
    // The direction changes the order of the index, not what it keeps unique.
    expect(table.uniques).toContainEqual(['form_id', 'heading']);
  });

  it('keeps a descending unique index unique over its columns', async () => {
    const db = connections.get();
    const insert = (heading: string) =>
      sql`insert into ddl_entries (form_id, heading, created_at) values (1, ${heading}, '2026-01-01 00:00:00')`.execute(db);

    await insert('a');
    await insert('b');
    // SQLite names the columns of the index, Postgres and MySQL its name.
    await expect(insert('a')).rejects.toThrow(
      /UNIQUE constraint failed: ddl_entries\.form_id, ddl_entries\.heading|"ddl_entries_title_desc"|'ddl_entries\.ddl_entries_title_desc'/,
    );
  });
});

describe.each(drivers)('an index with ascending columns named like a direction on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const odd: ModuleDefinition[] = [
      { name: 'ddl', migrations: new URL('../__fixtures__/migrations/ddl/odd-index-names/', import.meta.url) },
    ];

    await new Migrator(
      { modules: odd, root: workspaceTempDir('marmeon-odd-index-names-') } as unknown as Application,
      connections,
    ).migrate();
  });
  afterAll(() => close());

  it('sits on the columns named, `rank asc` not being `rank`', async () => {
    expect(await indexColumns(connections, driver, 'ddl_odd_index_names')).toEqual({
      ddl_odd_index_names_plain: ['rank', 'rank asc'],
      ddl_odd_index_names_unique: ['rank asc', 'meta.rank'],
    });
  });

  it('keeps an ascending column with a direction in its name that column, and unique over it', async () => {
    const db = connections.get();
    const insert = (rank: number, rankAsc: number) =>
      sql`insert into ddl_odd_index_names ("meta.rank", "rank", "rank asc") values (1, ${rank}, ${rankAsc})`.execute(db);

    await insert(1, 1);
    // Unique over (`rank asc`, `meta.rank`): a different `rank` does not make the row new.
    await expect(insert(2, 1)).rejects.toThrow(/ddl_odd_index_names_unique|ddl_odd_index_names\.rank asc/);
  });
});

describe('the descending columns of an index', () => {
  const indexes = (descending: unknown, unique = false) => {
    const blueprint = new Blueprint('entries');

    if (unique) blueprint.unique(['form_id', 'created_at', 'id'], { descending } as never);
    else blueprint.index(['form_id', 'created_at', 'id'], { descending } as never);

    return blueprint.allIndexes();
  };

  it('are kept in the order of the index, frozen, under the default name', () => {
    const [index] = indexes(['id', 'created_at']);

    expect(index).toEqual({
      columns: ['form_id', 'created_at', 'id'],
      unique: false,
      name: 'entries_form_id_created_at_id_index',
      descending: ['created_at', 'id'],
    });
    expect(Object.isFrozen(index!.descending)).toBe(true);
    expect(indexes(['form_id'], true)[0]).toMatchObject({ unique: true, descending: ['form_id'] });
  });

  it('given as an empty list leave every column ascending, as without the option', () => {
    expect(indexes([])[0]).toEqual({
      columns: ['form_id', 'created_at', 'id'],
      unique: false,
      name: 'entries_form_id_created_at_id_index',
    });
  });

  it.each([
    ['a single name instead of a list', 'id', /is a list of the index's column names/],
    ['a list with a number', [1], /is a list of the index's column names/],
    ['null', null, /is a list of the index's column names/],
    ['a column the index does not have', ['title'], /names "title", which is not a column of the index/],
    ['a column with its direction in the name', ['id desc'], /names "id desc", which is not a column of the index/],
    ['a column named twice', ['id', 'id'], /names "id" twice/],
  ])('refuse %s, so that no column is left ascending unseen', (_, descending, message) => {
    expect(() => indexes(descending)).toThrow(message);
    expect(() => indexes(descending, true)).toThrow(message);
  });

  it('are named among the options an index takes when a key is misspelt', () => {
    expect(() => new Blueprint('entries').index('id', { desc: ['id'] } as never)).toThrow(
      'The options of an index on "entries" are an object with `name`, `where` and `descending` only; got "desc".',
    );
  });

  it('are part of the plan of a migration, frozen with its columns', () => {
    const steps = planOf(
      {
        up: (schema) =>
          schema.create('entries', (table) => {
            table.id();
            table.integer('form_id');
            table.index(['form_id', 'id'], { name: 'entries_latest', descending: ['id'] });
          }),
      },
      'up',
    );
    const step = steps[0] as { blueprint: Blueprint };

    const [index] = step.blueprint.allIndexes();

    expect(index).toEqual({ columns: ['form_id', 'id'], unique: false, name: 'entries_latest', descending: ['id'] });
    expect(Object.isFrozen(index!.columns)).toBe(true);
    expect(Object.isFrozen(index!.descending)).toBe(true);
  });

  it('stay columns of the index when the caller changes its list afterwards', () => {
    const blueprint = new Blueprint('entries');
    const columns = ['form_id', 'created_at'];

    blueprint.index(columns, { name: 'entries_latest', descending: ['created_at'] });
    columns[1] = 'rank';
    expect(blueprint.allIndexes()[0]).toMatchObject({ columns: ['form_id', 'created_at'], descending: ['created_at'] });
  });
});

describe.each(otherDrivers)('a partial unique index with a descending column on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const partial: ModuleDefinition[] = [
      { name: 'ddl', migrations: new URL('../__fixtures__/migrations/ddl/descending-partial-indexes/', import.meta.url) },
    ];

    await new Migrator(
      { modules: partial, root: workspaceTempDir('marmeon-descending-partial-') } as unknown as Application,
      connections,
    ).migrate();
  });
  afterAll(() => close());

  it('is created with both the direction and the condition', async () => {
    const db = connections.get();
    const text =
      driver === 'sqlite'
        ? (await sql<{ text: string }>`select sql as text from sqlite_master where name = 'ddl_drafts_live_rank'`.execute(db))
            .rows[0]?.text
        : (
            await sql<{ text: string }>`select indexdef as text from pg_indexes where indexname = 'ddl_drafts_live_rank'`.execute(
              db,
            )
          ).rows[0]?.text;

    expect(text).toBe(
      driver === 'sqlite'
        ? `CREATE UNIQUE INDEX "ddl_drafts_live_rank" on "ddl_drafts" ("form_id", "rank" desc) where "stage" = 'live'`
        : "CREATE UNIQUE INDEX ddl_drafts_live_rank ON public.ddl_drafts USING btree (form_id, rank DESC) WHERE ((stage)::text = 'live'::text)",
    );
  });
});
