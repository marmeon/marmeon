import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshConnections, PGSQL_URL } from './__fixtures__/databases.ts';
import type { Connections } from './index.ts';
import { introspect } from './introspection.ts';
import { dropAllTables } from './migrations/drop-all.ts';
import { executePlan, planOf } from './schema/plan.ts';

// The Postgres cases run in `pnpm test:pgsql`, which sets MARMEON_TEST_PGSQL_URL.

describe.runIf(PGSQL_URL !== undefined)('the catalog queries of the framework, with a schema of the search_path that has relations and functions named like the catalog’s', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  const shadow = `shadow_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
  // `public` comes first, so that the shadow schema is not the current one (`migrate:fresh` drops the objects of the current schema), but it stands before pg_catalog.
  const searchPath = `public, ${shadow}, pg_catalog`;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections('pgsql', { managed: false }));
    db = connections.get<any>();
    await sql`create schema ${sql.id(shadow)}`.execute(db);
    // Empty relations: a query that reads one finds no table, no key and no role.
    for (const relation of ['pg_class', 'pg_namespace', 'pg_attribute', 'pg_constraint', 'pg_index', 'pg_type', 'pg_depend', 'pg_proc', 'pg_roles']) {
      // `pg_attribute` has a column of pseudo-type, which a view cannot hold.
      const columns = relation === 'pg_attribute' ? sql`attrelid, attname, attnum, atttypid, atttypmod, attnotnull, attisdropped` : sql`*`;
      await sql`create view ${sql.id(shadow, relation)} as select ${columns} from pg_catalog.${sql.id(relation)} where false`.execute(db);
    }
    // Functions that answer wrongly: a query that calls one finds no table.
    await sql`create function ${sql.id(shadow, 'to_regclass')}(text) returns regclass language sql as 'select null::regclass'`.execute(db);
    await sql`create function ${sql.id(shadow, 'quote_ident')}(name text) returns text language sql as $$ select name $$`.execute(db);
    await sql`create function ${sql.id(shadow, 'current_schemas')}(boolean) returns name[] language sql as 'select ''{}''::name[]'`.execute(db);
  });
  afterAll(async () => {
    try {
      await sql`drop schema if exists ${sql.id(shadow)} cascade`.execute(db);
    } finally {
      await close();
    }
  });

  /** Runs `body` in a transaction whose search_path names the shadow schema before pg_catalog. */
  const shadowed = <T>(body: (trx: Kysely<any>) => Promise<T>): Promise<T> =>
    connections.transaction(async (trx) => {
      await sql`select pg_catalog.set_config('search_path', ${searchPath}, true)`.execute(trx);
      return body(trx);
    });

  it('introspect() reads the columns, foreign keys, unique sets and primary keys of the real catalog', async () => {
    await sql`create table parents (id integer primary key, slug text not null unique)`.execute(db);
    await sql`create table children (id integer primary key, parent_id integer not null references parents (id), email text not null unique)`.execute(db);
    const run = (trx: Kysely<any>) => async <R>(text: string) => (await sql.raw<R>(text).execute(trx)).rows;
    const expected = await introspect(run(db), 'pgsql');
    expect([...expected.columns.keys()].filter((table) => ['children', 'parents'].includes(table)).sort()).toEqual(['children', 'parents']);
    expect(expected.foreignKeys.map((key) => `${key.table}.${key.column}`)).toEqual(['children.parent_id']);
    // An explicit pg_catalog in the search_path brings the catalog's own tables into every reading: only the two tables are compared.
    const mine = (facts: Awaited<ReturnType<typeof introspect>>) => ({
      columns: [...facts.columns].filter(([table]) => ['children', 'parents'].includes(table)),
      foreignKeys: facts.foreignKeys.filter((key) => key.table === 'children'),
      uniques: [...facts.uniques].filter((unique) => JSON.stringify(unique).match(/children|parents/)),
      primaryKeys: [...facts.primaryKeys].filter(([table]) => ['children', 'parents'].includes(table)),
    });
    expect(mine(expected).foreignKeys).toHaveLength(1);
    expect(mine(expected).primaryKeys).toHaveLength(2);
    expect(mine(await shadowed((trx) => introspect(run(trx), 'pgsql')))).toEqual(mine(expected));
  });

  it('a table rename with indexes: true renames the constraints and indexes it finds in the real catalog', async () => {
    await sql`create table old_things (id integer primary key, code text not null unique)`.execute(db);
    const steps = planOf({ up: (schema) => { schema.rename('old_things', 'new_things', { indexes: true }); } }, 'up');
    await shadowed((trx) => executePlan(trx, 'pgsql', steps));
    const names = (await sql<{ name: string }>`select i.relname::text as name from pg_catalog.pg_index x join pg_catalog.pg_class i on i.oid = x.indexrelid where x.indrelid = pg_catalog.to_regclass('new_things') order by 1`.execute(db)).rows.map((row) => row.name);
    expect(names).toEqual(['new_things_code_key', 'new_things_pkey']);
  });

  it('dropAllTables() drops what the role owns in its schema, though the catalog relations of the shadow schema are empty', async () => {
    await sql`create type mood as enum ('sad', 'happy')`.execute(db);
    await sql`create function answer() returns integer language sql as 'select 42'`.execute(db);
    await sql`create sequence lone_seq`.execute(db);
    await sql`create table droppable (id integer primary key)`.execute(db);
    await sql`create view droppable_view as select id from droppable`.execute(db);
    await shadowed((trx) => dropAllTables(trx, 'pgsql'));
    const left = async (query: string) => (await sql<{ name: string }>`${sql.raw(query)}`.execute(db)).rows.map((row) => row.name);
    expect(await left(`select c.relname::text as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'S')`)).toEqual([]);
    expect(await left(`select p.proname::text as name from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`)).toEqual([]);
    expect(await left(`select t.typname::text as name from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype = 'e'`)).toEqual([]);
  });
});
