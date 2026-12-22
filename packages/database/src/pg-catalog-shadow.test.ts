import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshConnections, PGSQL_URL, silent } from './__fixtures__/databases.ts';
import { Connections } from './connections.ts';
import { Migrator } from './index.ts';
import type { Application } from '@marmeon/core';
import { catalogRunner, catalogRunnerOn } from './catalog-path.ts';
import { introspect } from './introspection.ts';
import { dropAllTables } from './migrations/drop-all.ts';
import { assertNamesFitPgsql, executePlan, pgsqlCompared, pgsqlCuts, planOf } from './schema/plan.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import type { Transaction } from './builder.ts';

// The Postgres cases run in `pnpm test:pgsql`, which sets MARMEON_TEST_PGSQL_URL.

describe.runIf(PGSQL_URL !== undefined)(
  'the catalog queries of the framework, with a schema of the search_path that has relations and functions named like the catalog’s',
  () => {
    let connections: Connections;
    let close: () => Promise<void>;
    let db: Kysely<any>;
    const shadow = `shadow_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
    // `public` comes first, so that the shadow schema is not the current one (`migrate:fresh` drops the objects of the current schema), but it stands before pg_catalog.
    const searchPath = `public, ${shadow}, pg_catalog`;
    // Operators and types named like the catalog's, in a schema of their own: they stand before pg_catalog in `withOperators` paths only.
    const ops = `${shadow}_ops`;
    const operatorPath = `public, ${shadow}, ${ops}, pg_catalog`;

    beforeAll(async () => {
      ({ connections, close } = await freshConnections('pgsql', { managed: false }));
      db = connections.get<any>();
      await sql`create schema ${sql.id(shadow)}`.execute(db);
      // Empty relations: a query that reads one finds no table, no key and no role.
      for (const relation of [
        'pg_class',
        'pg_namespace',
        'pg_attribute',
        'pg_constraint',
        'pg_index',
        'pg_type',
        'pg_depend',
        'pg_proc',
        'pg_roles',
      ]) {
        // `pg_attribute` has a column of pseudo-type, which a view cannot hold.
        const columns =
          relation === 'pg_attribute' ? sql`attrelid, attname, attnum, atttypid, atttypmod, attnotnull, attisdropped` : sql`*`;

        await sql`create view ${sql.id(shadow, relation)} as select ${columns} from pg_catalog.${sql.id(relation)} where false`.execute(
          db,
        );
      }

      await sql`create schema ${sql.id(ops)}`.execute(db);
      // An operator that is never true, for every pair of types the catalog queries compare, and domains that stand in for the casts `regclass` and `text`.
      for (const [left, right] of [
        ['oid', 'oid'],
        ['name', 'name'],
        ['name', 'text'],
        ['text', 'text'],
        ['int2', 'int2'],
        ['int4', 'int4'],
        ['"char"', '"char"'],
        ['regclass', 'regclass'],
      ]) {
        const name = `never_${left}_${right}`.replaceAll('"', '');

        await sql
          .raw(`create function "${ops}"."${name}"(${left}, ${right}) returns boolean language sql as 'select false'`)
          .execute(db);
        await sql
          .raw(`create operator "${ops}".= (leftarg = ${left}, rightarg = ${right}, function = "${ops}"."${name}")`)
          .execute(db);
      }

      // The pairs of different types `pg_catalog` has no operator for: a schema named after it still wins for them.
      await sql
        .raw(`create function "${ops}".never_oid_regclass(oid, regclass) returns boolean language sql as 'select false'`)
        .execute(db);
      await sql
        .raw(`create operator "${ops}".= (leftarg = oid, rightarg = regclass, function = "${ops}".never_oid_regclass)`)
        .execute(db);
      await sql.raw(`create function "${ops}".never_and(int2, int4) returns int4 language sql as 'select 0'`).execute(db);
      await sql.raw(`create operator "${ops}".& (leftarg = int2, rightarg = int4, function = "${ops}".never_and)`).execute(db);
      await sql.raw(`create domain "${ops}".regclass as pg_catalog.text`).execute(db);
      await sql.raw(`create domain "${ops}".text as pg_catalog.text`).execute(db);
      await sql.raw(`create domain "${ops}".name as pg_catalog.text`).execute(db);
      // Functions that answer wrongly: a query that calls one finds no table.
      await sql`create function ${sql.id(shadow, 'to_regclass')}(text) returns regclass language sql as 'select null::regclass'`.execute(
        db,
      );
      await sql`create function ${sql.id(shadow, 'quote_ident')}(name text) returns text language sql as $$ select name $$`.execute(
        db,
      );
      await sql`create function ${sql.id(shadow, 'current_schemas')}(boolean) returns name[] language sql as 'select ''{}''::name[]'`.execute(
        db,
      );
    });
    afterAll(async () => {
      try {
        await sql`drop schema if exists ${sql.id(shadow)} cascade`.execute(db);
        await sql`drop schema if exists ${sql.id(ops)} cascade`.execute(db);
        await sql`drop schema if exists ${sql.id(`${shadow}_other`)} cascade`.execute(db);
      } finally {
        await close();
      }
    });

    /** Runs `body` in a transaction whose search_path names the shadow schema before pg_catalog. */
    const shadowed = <T>(body: (trx: Kysely<any>) => Promise<T>, path = searchPath): Promise<T> =>
      connections.transaction(async (trx: Transaction<any>) => {
        await sql`select pg_catalog.set_config('search_path', ${path}, true)`.execute(trx);

        return body(trx);
      });

    it('introspect() reads the columns, foreign keys, unique sets and primary keys of the real catalog', async () => {
      await sql`create table parents (id integer primary key, slug text not null unique)`.execute(db);
      await sql`create table children (id integer primary key, parent_id integer not null references parents (id), email text not null unique)`.execute(
        db,
      );
      const expected = await introspect(catalogRunner(db, 'pgsql'), 'pgsql');

      expect([...expected.columns.keys()].filter((table) => ['children', 'parents'].includes(table)).sort()).toEqual([
        'children',
        'parents',
      ]);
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
      // Inside a caller's transaction: the operators and the casts of the shadow schema do not answer, and the caller's path is back afterwards.
      const inside = await shadowed(async (trx) => {
        const facts = await introspect(catalogRunner(trx, 'pgsql'), 'pgsql');
        const path = (await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(trx)).rows[0]!
          .path;
        const rows = (await sql`select * from parents`.execute(trx)).rows;

        return { facts, path, rows };
      }, operatorPath);

      expect(mine(inside.facts)).toEqual(mine(expected));
      expect(inside.path).toBe(operatorPath);
      expect(inside.rows).toEqual([]);
    });

    it('a read that fails leaves the transaction aborted for the caller to roll back, and the connection with the path it had', async () => {
      const path = async () =>
        (await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(db)).rows[0]!.path;
      const before = await path();

      await expect(
        shadowed((trx) => catalogRunner(trx, 'pgsql')('select * from pg_catalog.no_such_relation'), operatorPath),
      ).rejects.toThrow(/no_such_relation/);
      expect(await path()).toBe(before);
    });

    it('introspect() on a connection outside a transaction reads the real catalog, and leaves the path of the connection as it was', async () => {
      const { rows: before } = await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(db);
      const result = await db.connection().execute(async (lease) => {
        await sql`select pg_catalog.set_config('search_path', ${operatorPath}, false)`.execute(lease);
        try {
          const facts = await introspect(catalogRunner(lease, 'pgsql'), 'pgsql');
          const path = (await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(lease))
            .rows[0]!.path;
          const rows = (await sql`select * from parents`.execute(lease)).rows;

          return {
            tables: [...facts.columns.keys()].filter((table) => ['children', 'parents'].includes(table)).sort(),
            keys: facts.foreignKeys.map((key) => `${key.table}.${key.column}`),
            path,
            rows,
          };
        } finally {
          await sql`select pg_catalog.set_config('search_path', ${before[0]!.path}, false)`.execute(lease);
        }
      });

      expect(result).toEqual({ tables: ['children', 'parents'], keys: ['children.parent_id'], path: operatorPath, rows: [] });
    });

    it('catalogRunnerOn() reads through one driver connection under the same path, and sets the path back', async () => {
      const { rows: before } = await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(db);
      const result = await db.connection().execute(async (lease) =>
        lease.getExecutor().provideConnection(async (connection) => {
          await sql`select pg_catalog.set_config('search_path', ${operatorPath}, false)`.execute(lease);
          try {
            const facts = await introspect(catalogRunnerOn(connection, 'pgsql'), 'pgsql');
            const path = (await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(lease))
              .rows[0]!.path;

            return { keys: facts.foreignKeys.map((key) => `${key.table}.${key.column}`), path };
          } finally {
            await sql`select pg_catalog.set_config('search_path', ${before[0]!.path}, false)`.execute(lease);
          }
        }),
      );

      expect(result).toEqual({ keys: ['children.parent_id'], path: operatorPath });
    });

    it('catalogRunnerOn() inside a transaction of the caller leaves the path the caller set, and the path of the session as it was', async () => {
      const result = await db.connection().execute(async (lease) =>
        lease.getExecutor().provideConnection(async (connection) => {
          const current = async () =>
            (await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(lease)).rows[0]!.path;
          const session = await current();

          await sql`begin`.execute(lease);
          let facts: Awaited<ReturnType<typeof introspect>>;
          let inside: string;

          try {
            await sql`select pg_catalog.set_config('search_path', 'x, public', true)`.execute(lease);
            facts = await introspect(catalogRunnerOn(connection, 'pgsql'), 'pgsql');
            inside = await current();
          } catch (error) {
            await sql`rollback`.execute(lease);
            throw error;
          }

          await sql`commit`.execute(lease);

          return { found: facts.columns.has('parents'), inside, session, after: await current() };
        }),
      );

      expect(result.found).toBe(true);
      expect(result.inside).toBe('x, public');
      expect(result.after).toBe(result.session);
    });

    it('inside connections.transaction(), a read through connections.get() leaves the search_path of the transaction and the schema of an unqualified create table alone', async () => {
      const result = await connections.transaction(async () => {
        const here = connections.get<any>();

        await sql`select pg_catalog.set_config('search_path', ${operatorPath}, true)`.execute(here);
        const current = async () =>
          (await sql<{ path: string }>`select pg_catalog.current_setting('search_path') as path`.execute(here)).rows[0]!.path;
        const before = await current();
        const facts = await introspect(catalogRunner(here, 'pgsql'), 'pgsql');
        const after = await current();

        await sql`create table landed_in_app_schema (id integer)`.execute(here);
        const landed = (
          await sql<{
            schema: string;
          }>`select n.nspname::pg_catalog.text as schema from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace where c.relname operator(pg_catalog.=) 'landed_in_app_schema'`.execute(
            here,
          )
        ).rows[0]!.schema;

        return { found: facts.columns.has('parents'), before, after, landed };
      });

      expect(result).toEqual({ found: true, before: operatorPath, after: operatorPath, landed: 'public' });
    });

    it('a table rename with indexes: true renames the constraints and indexes it finds in the real catalog', async () => {
      await sql`create table old_things (id integer primary key, code text not null unique)`.execute(db);
      const steps = planOf(
        {
          up: (schema) => {
            schema.rename('old_things', 'new_things', { indexes: true });
          },
        },
        'up',
      );

      await shadowed((trx) => executePlan(trx, 'pgsql', steps), operatorPath);
      const names = (
        await sql<{
          name: string;
        }>`select i.relname::text as name from pg_catalog.pg_index x join pg_catalog.pg_class i on i.oid = x.indexrelid where x.indrelid = pg_catalog.to_regclass('new_things') order by 1`.execute(
          db,
        )
      ).rows.map((row) => row.name);

      expect(names).toEqual(['new_things_code_key', 'new_things_pkey']);
    });

    it('a name of 70 bytes is refused with D5 though a domain called name stands before pg_catalog in the search_path', async () => {
      const names = [{ name: 'x'.repeat(70), what: 'index name', hint: 'Shorten it.' }];

      await expect(shadowed((trx) => assertNamesFitPgsql(trx, names), operatorPath)).rejects.toThrow(
        /^\[marmeon:D5\] The index name "x{70}" is longer than Postgres's 63 bytes/,
      );
    });

    it('a name that fits passes assertNamesFitPgsql under the shadow path, and pgsqlCuts cuts a long name at 63 bytes', async () => {
      await shadowed(
        (trx) => assertNamesFitPgsql(trx, [{ name: 'short_name', what: 'index name', hint: 'Shorten it.' }]),
        operatorPath,
      );
      // A short name comes back the same through a domain called name; only a name over 63 bytes shows whether the cut is the catalog's.
      const steps = planOf(
        {
          up: (schema) => {
            schema.create('made', (table: any) => table.string('a'));
            schema.drop('y'.repeat(70));
          },
        },
        'up',
      );
      const cuts = await shadowed((trx) => pgsqlCuts(trx, steps), operatorPath);

      expect([...cuts]).toEqual(pgsqlCompared(steps).map((name) => [name, Buffer.from(name).subarray(0, 63).toString('hex')]));
      expect(cuts.get('y'.repeat(70))).toBe(Buffer.from('y'.repeat(63)).toString('hex'));
    });

    it('the migrator reads the tables and columns of the app through its own connection, though the search_path of the database names the shadow schemas', async () => {
      const database = (await sql<{ name: string }>`select pg_catalog.current_database() as name`.execute(db)).rows[0]!.name;

      await sql.raw(`alter database "${database}" set search_path = ${operatorPath}`).execute(db);
      const later = new Connections({ connections: { default: connections.options() }, root: '/', logger: silent });

      try {
        const { columns } = await new Migrator(
          { modules: [], root: tempDir('marmeon-catalog-shadow-') } as unknown as Application,
          later,
        ).undescribedColumns('default', []);

        expect([...columns.keys()].filter((table) => ['children', 'parents'].includes(table)).sort()).toEqual([
          'children',
          'parents',
        ]);
      } finally {
        await later.destroy();
        await sql.raw(`alter database "${database}" reset search_path`).execute(db);
      }
    });

    it('introspect() names a foreign key target the path of the app does not find with its schema, though a table of that name is there', async () => {
      const other = `${shadow}_other`;

      await sql`create schema ${sql.id(other)}`.execute(db);
      await sql`create table users (id integer primary key)`.execute(db);
      await sql`create table ${sql.id(other, 'users')} (id integer primary key)`.execute(db);
      await sql`create table posts (id integer primary key, author_id integer references ${sql.id(other, 'users')} (id), owner_id integer references users (id))`.execute(
        db,
      );
      const keys = (await introspect(catalogRunner(db, 'pgsql'), 'pgsql')).foreignKeys.filter((key) => key.table === 'posts');

      expect(keys.map((key) => `${key.column}->${key.references}`).sort()).toEqual([
        `author_id->${other}.users`,
        'owner_id->users',
      ]);
      const underShadow = await shadowed(
        async (trx) =>
          (await introspect(catalogRunner(trx, 'pgsql'), 'pgsql')).foreignKeys.filter((key) => key.table === 'posts'),
        operatorPath,
      );

      expect(underShadow).toEqual(keys);
    });

    it('dropAllTables() drops what the role owns in its schema, though the catalog relations of the shadow schema are empty', async () => {
      await sql`create type mood as enum ('sad', 'happy')`.execute(db);
      await sql`create function answer() returns integer language sql as 'select 42'`.execute(db);
      await sql`create sequence lone_seq`.execute(db);
      // Routines whose arguments print as the types the shadow schema has the names of: dropped by what they are, not by a name read under another path.
      await sql`create function takes_text(text) returns integer language sql as 'select 1'`.execute(db);
      await sql`create function takes_regclass(regclass) returns integer language sql as 'select 1'`.execute(db);
      await sql`create table droppable (id integer primary key)`.execute(db);
      await sql`create view droppable_view as select id from droppable`.execute(db);
      await shadowed((trx) => dropAllTables(trx, 'pgsql'), operatorPath);
      const left = async (query: string) =>
        (await sql<{ name: string }>`${sql.raw(query)}`.execute(db)).rows.map((row) => row.name);

      expect(
        await left(
          `select c.relname::text as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'S')`,
        ),
      ).toEqual([]);
      expect(
        await left(
          `select p.proname::text as name from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`,
        ),
      ).toEqual([]);
      expect(
        await left(
          `select t.typname::text as name from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype = 'e'`,
        ),
      ).toEqual([]);
    });
  },
);
