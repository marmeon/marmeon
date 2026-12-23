import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Application } from '@marmeon/core';
import {
  DummyDriver,
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type RawBuilder,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { freshConnections, PGSQL_URL, type TestDriver, otherDrivers } from '../__fixtures__/databases.ts';
import type { Connections } from '../connections.ts';
import { Migrator } from '../index.ts';
import { runMigration } from '../migrations/run.ts';
import type { Blueprint } from './blueprint.ts';
import { assertNamesFitPgsql, executePlan, pgsqlCompared, pgsqlCuts, pgsqlNames, planOf, type PlanStep } from './plan.ts';
import { Schema, SchemaError } from './schema.ts';
import type { Transaction } from '../builder.ts';

describe.each(otherDrivers)('the plan of a migration on %s', (driver: TestDriver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeEach(async () => ({ connections, close } = await freshConnections(driver)));
  afterEach(() => close());

  const tables = async () => (await connections.get<any>().introspection.getTables()).map((table) => table.name);

  it.runIf(driver === 'pgsql')(
    'runs a schema change, a data change and the schema change after it in the order they were added',
    async () => {
      await runMigration(connections, {
        up: (schema) => {
          schema.create('notes', (table) => {
            table.id();
            table.string('title');
          });
          schema.data(async (db) => {
            await db
              .insertInto('notes')
              .values([{ title: 'a' }, { title: 'b' }])
              .execute();
          });
          schema.alter('notes', (table) => table.string('slug').nullable());
          schema.data(async (db) => {
            await sql`update notes set slug = title`.execute(db);
          });
          schema.alter('notes', (table) => table.notNull('slug'));
        },
      });
      const db = connections.get<any>();

      expect(await db.selectFrom('notes').select(['title', 'slug']).orderBy('id').execute()).toEqual([
        { title: 'a', slug: 'a' },
        { title: 'b', slug: 'b' },
      ]);
      await expect(db.insertInto('notes').values({ title: 'c', slug: null }).execute()).rejects.toThrow(/not-null|null value/i);
    },
  );

  it('refuses to make a column NOT NULL on SQLite before any step runs, and does it on Postgres', async () => {
    await runMigration(connections, {
      up: (schema) =>
        schema.create('notes', (table) => {
          table.id();
          table.string('slug').nullable();
        }),
    });
    const change = runMigration(connections, {
      up: (schema) => {
        schema.create('other', (table) => table.id());
        schema.alter('notes', (table) => table.notNull('slug'));
      },
    });

    if (driver === 'sqlite') {
      await expect(change).rejects.toThrow(
        /D18.*cannot make the column "slug" NOT NULL on SQLite.*docs\/migrations\.md#changing-the-data/s,
      );
      expect(await tables()).not.toContain('other');
    } else {
      await change;
      const db = connections.get<any>();

      await expect(db.insertInto('notes').values({ slug: null }).execute()).rejects.toThrow(/not-null|null value/i);
    }
  });

  it.runIf(driver === 'sqlite')('refuses nullable() on SQLite with D18', async () => {
    await runMigration(connections, {
      up: (schema) =>
        schema.create('notes', (table) => {
          table.id();
          table.string('slug');
        }),
    });
    await expect(
      runMigration(connections, { up: (schema) => schema.alter('notes', (table) => table.nullable('slug')) }),
    ).rejects.toThrow(/D18.*nullable on SQLite/s);
  });

  it.runIf(driver === 'pgsql')('runs rename, new column, nullability change and drop in that order', async () => {
    await runMigration(connections, {
      up: (schema) =>
        schema.create('notes', (table) => {
          table.id();
          table.string('a').nullable();
          table.string('z').nullable();
        }),
    });
    const statements: string[] = [];

    connections.onQuery((query) => statements.push(query.sql));
    await runMigration(connections, {
      up: (schema) =>
        schema.alter('notes', (table) => {
          table.dropColumn('z');
          table.notNull('b');
          table.string('c').nullable();
          table.renameColumn('a', 'b');
        }),
    });
    expect(statements.filter((text) => /^alter table/i.test(text))).toEqual([
      'alter table "notes" rename column "a" to "b"',
      'alter table "notes" add column "c" varchar(255)',
      'alter table "notes" alter column "b" set not null',
      'alter table "notes" drop column "z"',
    ]);
  });

  it.runIf(driver === 'pgsql')('lets a column hold NULL again with nullable(), and writes one ALTER per change', async () => {
    await runMigration(connections, {
      up: (schema) =>
        schema.create('notes', (table) => {
          table.id();
          table.string('slug');
        }),
    });
    const statements: string[] = [];

    connections.onQuery((query) => statements.push(query.sql));
    await runMigration(connections, { up: (schema) => schema.alter('notes', (table) => table.nullable('slug')) });
    expect(statements.filter((text) => /^alter table/i.test(text))).toEqual([
      'alter table "notes" alter column "slug" drop not null',
    ]);
    await connections.get<any>().insertInto('notes').values({ slug: null }).execute();
  });

  it.runIf(driver === 'pgsql')('rolls the whole migration back when a row still holds NULL', async () => {
    await runMigration(connections, {
      up: (schema) => {
        schema.create('notes', (table) => {
          table.id();
          table.string('slug').nullable();
        });
        schema.data(async (db) => {
          await db.insertInto('notes').values({ slug: null }).execute();
        });
      },
    });
    await expect(
      runMigration(connections, {
        up: (schema) => {
          schema.create('other', (table) => table.id());
          schema.alter('notes', (table) => table.notNull('slug'));
        },
      }),
    ).rejects.toThrow(/null/i);
    expect(await tables()).not.toContain('other');
    await connections.get<any>().insertInto('notes').values({ slug: null }).execute();
  });

  it('refuses notNull() when a table is created, and a column named twice', () => {
    expect(() =>
      planOf(
        {
          up: (schema) =>
            schema.create('notes', (table) => {
              table.id();
              table.notNull('id');
            }),
        },
        'up',
      ),
    ).toThrow(/only work when changing a table/);
    expect(() =>
      planOf(
        {
          up: (schema) =>
            schema.alter('notes', (table) => {
              table.notNull('slug');
              table.nullable('slug');
            }),
        },
        'up',
      ),
    ).toThrow(/twice/);
  });

  it('hands the data step the driver', async () => {
    let seen: string | undefined;

    await runMigration(connections, {
      up: (schema) =>
        schema.data(async (_db, context) => {
          seen = context.driver;
        }),
    });
    expect(seen).toBe(driver);
  });

  it("runs the statement of the connection's driver only, and nothing for a driver without one", async () => {
    await runMigration(connections, {
      up: (schema) => {
        schema.raw({ sqlite: sql`create table from_sqlite (id integer)` });
        schema.raw({ pgsql: sql`create table from_pgsql (id integer)` });
        schema.raw(sql`create table from_both (id integer)`);
      },
    });
    expect((await tables()).filter((name) => name.startsWith('from_')).sort()).toEqual(
      driver === 'sqlite' ? ['from_both', 'from_sqlite'] : ['from_both', 'from_pgsql'],
    );
  });

  it('rolls back the schema changes before a data step that fails', async () => {
    await expect(
      runMigration(connections, {
        up: (schema) => {
          schema.create('half', (table) => table.id());
          schema.data(async () => {
            throw new Error('the backfill failed');
          });
        },
      }),
    ).rejects.toThrow('the backfill failed');
    expect(await tables()).not.toContain('half');
  });

  it('closes the plan when up() returns: a later call from a data step throws and the transaction is rolled back', async () => {
    await expect(
      runMigration(connections, {
        up: (schema) => {
          schema.create('first', (table) => table.id());
          schema.data(async () => {
            schema.create('late', (table) => table.id());
          });
        },
      }),
    ).rejects.toThrow(/plan of this migration is closed/);
    expect(await tables()).not.toContain('first');
    expect(await tables()).not.toContain('late');
  });

  it('refuses a data step added after the plan is closed', () => {
    let kept: Schema | undefined;

    planOf({ up: (schema) => void (kept = schema) }, 'up');
    expect(() => kept!.data(async () => {})).toThrow(/closed/);
    expect(() => kept!.raw(sql`select 1`)).toThrow(/closed/);
  });

  it('refuses an up() that returns a promise with D14, and runs nothing of it', async () => {
    const asynchronous = {
      // What a migration written for the schema that ran every call looks like.
      up: async (schema: Schema) => {
        schema.create('eager', (table) => table.id());
        await Promise.resolve();
        schema.create('late', (table) => table.id());
      },
    };

    await expect(runMigration(connections, asynchronous)).rejects.toThrow(
      /^\[marmeon:D14\] .*up\(\) returned a promise.*docs\/migrations\.md#changing-the-data/s,
    );
    expect(await tables()).not.toContain('eager');
    expect(await tables()).not.toContain('late');
  });

  it('names the file of an async migration the migrator refuses, and leaves the record empty', async () => {
    const dir = mkdtempSync(join(tempDir('marmeon-plan-'), 'm-'));

    writeFileSync(
      join(dir, '2026_01_01_000000_async_one.ts'),
      "export default { up: async (schema: any) => { schema.create('eager', (table: any) => table.id()); } };",
    );
    const migrator = new Migrator(
      { modules: [{ name: 'x', migrations: dir }], root: '/' } as unknown as Application,
      connections,
    );

    await expect(migrator.migrate()).rejects.toThrow(
      /^\[marmeon:D14\] Migration 2026_01_01_000000_async_one \(module "x"\): up\(\) returned a promise/,
    );
    expect(await tables()).not.toContain('eager');
    expect((await migrator.status()).map((file) => file.batch)).toEqual([undefined]);
  });

  it('makes the plans of every pending migration before it runs the first', async () => {
    const dir = mkdtempSync(join(tempDir('marmeon-plan-'), 'm-'));

    for (const [name, up] of [
      ['2026_01_01_000000_first', "(schema: any) => schema.create('one', (table: any) => table.id())"],
      ['2026_01_02_000000_second', "(schema: any) => schema.create('two', (table: any) => table.id())"],
      ['2026_01_03_000000_third', "async (schema: any) => { schema.create('three', (table: any) => table.id()); }"],
    ] as const) {
      writeFileSync(join(dir, `${name}.ts`), `export default { up: ${up} };`);
    }

    const migrator = new Migrator(
      { modules: [{ name: 'x', migrations: dir }], root: '/' } as unknown as Application,
      connections,
    );

    await expect(migrator.migrate()).rejects.toThrow(/\[marmeon:D14\] Migration 2026_01_03_000000_third/);
    expect(await tables()).not.toContain('one');
    expect((await migrator.status()).map((file) => file.batch)).toEqual([undefined, undefined, undefined]);
  });

  it('refuses the same for down()', async () => {
    await runMigration(connections, { up: (schema) => schema.create('kept', (table) => table.id()) });
    const migration = { up: () => {}, down: async (schema: Schema) => schema.drop('kept') };

    await expect(runMigration(connections, migration, { direction: 'down' })).rejects.toThrow(
      /\[marmeon:D14\].*down\(\) returned a promise/s,
    );
    expect(await tables()).toContain('kept');
  });

  describe('the description of a table is closed when its callback returns', () => {
    it('refuses a callback that returns a promise with D14', () => {
      expect(() =>
        planOf(
          {
            up: (schema) =>
              schema.create('late_columns', async (table) => {
                table.id();
                await Promise.resolve();
                table.string('late');
              }),
          },
          'up',
        ),
      ).toThrow(/\[marmeon:D14\].*late_columns.*promise/s);
    });

    it('refuses a column, an index and a modifier added later from a data step, and rolls back', async () => {
      let blueprint: Blueprint | undefined;
      let column: { nullable(): unknown } | undefined;
      const later: Array<() => unknown> = [
        () => blueprint!.string('injected'),
        () => blueprint!.index('id'),
        () => column!.nullable(),
        () => blueprint!.notNull('name'),
      ];

      for (const attempt of later) {
        await expect(
          runMigration(connections, {
            up: (schema) => {
              schema.create('sealed', (table) => {
                blueprint = table;
                table.id();
                column = table.string('name');
              });
              schema.data(async () => void attempt());
            },
          }),
        ).rejects.toThrow(/plan of this migration is closed/);
        expect(await tables()).not.toContain('sealed');
      }
    });
  });

  describe('a data step may not change the schema', () => {
    const inData = (run: (db: any) => Promise<unknown>) =>
      runMigration(connections, { up: (schema) => schema.data(async (db) => void (await run(db))) });

    it('refuses the DDL of the query builder with D4', async () => {
      await expect(inData((db) => db.schema.createTable('sneaky').addColumn('id', 'integer').execute())).rejects.toThrow(
        /^\[marmeon:D4\]/,
      );
      await expect(
        inData((db) => db.schema.createIndex('sneaky_index').on('migrations').column('name').execute()),
      ).rejects.toThrow(/\[marmeon:D4\]/);
      expect(await tables()).not.toContain('sneaky');
    });

    it('refuses raw DDL with D4, and allows raw SQL that only mentions the words', async () => {
      await expect(inData((db) => sql`alter table notes add column x integer`.execute(db))).rejects.toThrow(/\[marmeon:D4\]/);
      await expect(inData((db) => sql`select 1; drop table notes`.execute(db))).rejects.toThrow(/\[marmeon:D4\]/);
      await expect(inData((db) => sql`select 'create table x' as created`.execute(db))).resolves.toBeUndefined();
    });

    it('refuses DDL inside a nested raw fragment, and a Postgres DO block', async () => {
      await expect(inData((db) => sql`${sql.raw('create table nested (id integer)')}`.execute(db))).rejects.toThrow(
        /\[marmeon:D4\]/,
      );
      await expect(inData((db) => sql`${sql`${sql.raw('drop table nested')}`}`.execute(db))).rejects.toThrow(/\[marmeon:D4\]/);
      await expect(
        inData((db) =>
          sql`-- block\n DO ${sql.raw('$' + '$')} begin execute 'create table viado (id int)'; end ${sql.raw('$' + '$')}`.execute(
            db,
          ),
        ),
      ).rejects.toThrow(/\[marmeon:D4\]/);
      await expect(
        inData((db) => sql`select 1; ${sql.raw('do')} ${sql.raw('$' + '$')} begin end ${sql.raw('$' + '$')}`.execute(db)),
      ).rejects.toThrow(/\[marmeon:D4\]/);
      expect(await tables()).not.toContain('nested');
    });

    it('refuses a write to the tables of the migrator with D4', async () => {
      await expect(
        inData((db) => db.insertInto('migrations').values({ name: 'forged', module: 'x', batch: 1 }).execute()),
      ).rejects.toThrow(/\[marmeon:D4\]/);
      await expect(inData((db) => db.deleteFrom('migration_lock').execute())).rejects.toThrow(SchemaError);
    });
  });

  describe('is checked as a whole before its first step', () => {
    it('refuses what the driver cannot do, before any step has run', async () => {
      let ran = false;
      const migration = {
        up: (schema: Schema) => {
          schema.create('before_the_refused_one', (table) => table.id());
          schema.data(async () => {
            ran = true;
          });
          if (driver === 'sqlite') {
            // SQLite adds no column whose default is computed.
            schema.alter('before_the_refused_one', (table) => table.uuid('public_id').useUuidv7());
          } else {
            // Postgres would cut the default name of this index at 63 bytes.
            schema.create('another_long_table_name_here', (table) => {
              table.string('first_long_column_name');
              table.string('second_long_column_name');
              table.index(['first_long_column_name', 'second_long_column_name']);
            });
          }
        },
      };

      await expect(runMigration(connections, migration)).rejects.toThrow(
        driver === 'sqlite' ? /UUIDv7 column/ : /\[marmeon:D5\]/,
      );
      expect(ran).toBe(false);
      expect(await tables()).not.toContain('before_the_refused_one');
    });
  });
});

describe('what up() refuses while it builds the plan', () => {
  it('does not let the build callback of create() change the table after its name was checked', () => {
    expect(() =>
      new Schema().create('items', (table: any) => {
        table.table = 'otherdb.items';
        table.string('x');
      }),
    ).toThrow(TypeError);
    const steps = planOf(
      {
        up: (schema) =>
          schema.create('items', (table: any) => {
            try {
              table.table = 'migrations';
            } catch {}

            table.string('x');
          }),
      },
      'up',
    );

    expect((steps[0] as { blueprint: Blueprint }).blueprint.table).toBe('items');
  });

  it('refuses a name with a dot in create() and as the new name of rename() with D31, and keeps it for the rest', () => {
    for (const name of ['audit.items', 'main.items', 'a.b.c', '.items', 'items.', ' a . b']) {
      expect(() => new Schema().create(name, (table: any) => table.string('x')), name).toThrow(
        /^\[marmeon:D31\] Cannot create the table /,
      );
      expect(() => new Schema().rename('items', name), name).toThrow(/^\[marmeon:D31\] Cannot rename a table to /);
    }

    expect(() => new Schema().create('audit_items', (table: any) => table.string('x'))).not.toThrow();
    expect(() => new Schema().rename('audit.items', 'items')).not.toThrow();
    for (const name of ['audit.items', 'a.b']) {
      expect(() => new Schema().alter(name, (table: any) => table.string('x')), name).not.toThrow();
      expect(() => new Schema().drop(name), name).not.toThrow();
      expect(() => new Schema().dropIfExists(name), name).not.toThrow();
    }

    // A down() is not checked against the migrations: it plans a dotted create and rename.
    const down = planOf(
      {
        up: () => {},
        down: (schema) => {
          schema.create('main.items', (table: any) => table.string('x'));
          schema.rename('items', 'x.items');
        },
      },
      'down',
    );

    expect(down.map((step) => step.kind)).toEqual(['create', 'rename']);
    // The table of the migrator keeps D4, which comes first.
    expect(() => new Schema().create('public.migrations', (table: any) => table.string('x'))).toThrow(/^\[marmeon:D4\]/);
    expect(() => new Schema().rename('items', 'public.migrations')).toThrow(/^\[marmeon:D4\]/);
  });

  it('refuses to change the table of the migrator by any name Kysely reads as it, and allows another', () => {
    for (const name of [
      'migrations',
      'public.migrations',
      'public. migrations',
      'public.migrations.x',
      'main.migration_lock',
      'a. Migrations .x',
    ]) {
      expect(() => new Schema().dropIfExists(name), name).toThrow(/^\[marmeon:D4\]/);
      expect(() => new Schema().alter(name, (table: any) => table.string('x')), name).toThrow(/^\[marmeon:D4\]/);
      expect(() => new Schema().rename(name, 'other'), name).toThrow(/^\[marmeon:D4\]/);
    }

    expect(() => new Schema().dropIfExists('public.orders.x')).not.toThrow();
    expect(() => new Schema().dropIfExists('orders')).not.toThrow();
  });

  it('refuses raw SQL that names a table of the migrator, and allows a literal that only says its name', () => {
    const schema = new Schema();

    for (const name of ['migrations', 'migration_lock']) {
      expect(() => schema.raw(sql`drop table ${sql.raw(name)}`)).toThrow(/\[marmeon:D4\]/);
      expect(() => schema.raw({ pgsql: sql`delete from "${sql.raw(name)}"` })).toThrow(SchemaError);
    }

    expect(() => schema.raw({ pgsql: sql`select 'migrations' as name`, mysql: sql`select 'migrations' as name` })).not.toThrow();
    // SQLite takes a string for a name where a name is expected (`delete from 'migrations'`), so it counts there.
    expect(() => schema.raw({ sqlite: sql`select 'migrations' as name` })).toThrow(/\[marmeon:D4\]/);
    expect(() => schema.raw({ sqlite: sql`delete from 'migrations'` })).toThrow(/\[marmeon:D4\]/);
  });

  it('does not read the comments of a raw statement', () => {
    const schema = new Schema();

    expect(() =>
      schema.raw(sql`-- runs before the migrations that follow
      create index notes_index on notes (id)`),
    ).not.toThrow();
    expect(() => schema.raw(sql`/* migrations */ create index notes_index on notes (id)`)).not.toThrow();
    expect(() => schema.raw(sql`/* note */ drop table migrations`)).toThrow(/names "migrations", a table of the migrator/);
  });

  describe('the mysql statement of schema.raw(), lexed as MySQL does', () => {
    const mysql = (text: string) => () => new Schema().raw({ mysql: sql.raw(text) });

    it.each([
      ['a plain name', 'drop table migrations'],
      ['a name in backticks', 'drop table `migrations`'],
      ['a name in double quotes (ANSI_QUOTES)', 'drop table "migration_lock"'],
      ['an executable comment', '/*! drop table migrations */ select 1'],
      ['an executable comment with a version', 'select 1 /*!50100 , (select count(*) from migrations) */'],
      ['an optimizer hint', 'select /*+ no_index(migrations) */ 1'],
      [
        'a string that a backslash keeps open until the quote after the escaped one',
        "select '\\'' ; delete from migrations ; select ''",
      ],
      ['a statement after a # comment with an apostrophe in it', "select 1 # it's\n; delete from migrations\n# don't"],
      ['a statement after a comment with an apostrophe in it', "/* it's */ delete from migrations; /* don't */"],
      ['arithmetic that only looks like a -- comment', 'select 1--1 ; delete from migrations'],
      ['a quote inside an executable comment that the server may skip', "delete /*!99999 ' */ from migrations /*!99999 ' */"],
      ['a quote inside an optimizer hint', "delete /*+ ' */ from migrations /*+ ' */"],
      ['an unterminated string', "select 'abc ; delete from migrations"],
      ['an unterminated comment', 'select 1 /* delete from migrations'],
    ])('refuses %s with D4', (_name, text) => {
      expect(mysql(text)).toThrow(/\[marmeon:D4\].*a table of the migrator/);
    });

    it.each([
      ['the name in a string', "select 'migrations' as name"],
      ['a string with an escaped quote that holds the name', "select 'it\\'s migrations'"],
      ['a string with a doubled quote that holds the name', "select 'it''s migrations'"],
      ['a comment with the name', '/* migrations */ create index notes_index on notes (id)'],
      ['a # comment with the name', 'select 1 # migrations\n, 2'],
      ['a -- comment with the name', 'select 1 -- migrations\n, 2'],
      ['a name with a longer name around it', 'select * from migrations_archive'],
      ['an optimizer hint that names no table of the migrator', "select /*+ no_index(t) */ 'note' from t"],
    ])('allows %s', (_name, text) => {
      expect(mysql(text)).not.toThrow();
    });

    it('says that every word counts when the statement has an executable comment', () => {
      expect(mysql('select /*! 1 */ 2 from migrations')).toThrow(
        /a statement with a \/\*! or \/\*\+ comment is read with every word/,
      );
      expect(mysql('select 2 from migrations')).toThrow(/^(?!.*every word)/s);
    });

    it('reads a name made with sql.id(), sql.table() or sql.ref() as the name it is', () => {
      for (const name of [sql.id('migrations'), sql.table('migration_lock'), sql.ref('migrations.id')]) {
        expect(() => new Schema().raw({ mysql: sql`select 1 from ${name}` })).toThrow(/\[marmeon:D4\]/);
        expect(() => new Schema().raw({ pgsql: sql`select 1 from ${name}` })).toThrow(/\[marmeon:D4\]/);
      }

      expect(() => new Schema().raw({ mysql: sql`select ${'migrations'}` })).not.toThrow();
      // A name that holds `--` or a quote must not hide what follows it from the guard.
      for (const driver of ['pgsql', 'sqlite'] as const) {
        expect(() => new Schema().raw({ [driver]: sql`with ${sql.id('--')} as (select 1) delete from migrations` })).toThrow(
          /\[marmeon:D4\]/,
        );
        expect(() =>
          new Schema().raw({ [driver]: sql`select ${sql.id("'")} from ${sql.id('migrations')}, ${sql.id("'")}` }),
        ).toThrow(/\[marmeon:D4\]/);
      }

      expect(() => new Schema().raw({ mysql: sql`select ${sql.id('--')} from ${sql.id('migrations')}` })).toThrow(
        /\[marmeon:D4\]/,
      );
    });

    describe('a part that is no plain name or value still shows its words', () => {
      const db = new Kysely<any>({
        dialect: {
          createAdapter: () => new MysqlAdapter(),
          createDriver: () => new DummyDriver(),
          createIntrospector: (d: Kysely<any>) => new MysqlIntrospector(d),
          createQueryCompiler: () => new MysqlQueryCompiler(),
        },
      });
      const forms: [string, RawBuilder<unknown>][] = [
        ['sql.table().as()', sql`update ${sql.table('migrations').as('m')} set batch = 0`],
        ['sql.id().as()', sql`update ${sql.id('migrations').as('m')} set batch = 0`],
        ['sql``.as()', sql`update ${sql`migrations`.as('m')} set batch = 0`],
        ['db.dynamic.table().as()', sql`update ${db.dynamic.table('migrations').as('m')} set batch = 0`],
        ['a function over a reference', sql`select ${db.fn.max(sql.ref('migrations.batch'))}`],
        ['a nested select', sql`insert into t ${db.selectFrom('migrations').select('id')}`],
        ['a nested update', sql`${db.updateTable('migrations').set({ batch: 0 })}`],
        ['a fragment behind an empty parameter', sql`${sql``}${sql.raw('select')} * from migrations`],
      ];

      it.each(
        forms.flatMap(([name, form]) => (['pgsql', 'sqlite', 'mysql'] as const).map((driver) => [name, driver, form] as const)),
      )('refuses %s on %s', (_name, driver, form) => {
        expect(() => new Schema().raw({ [driver]: form })).toThrow(/\[marmeon:D4\]/);
      });

      it('does not read a bound value in a nested query, and still reads its names', () => {
        expect(() =>
          new Schema().raw({ pgsql: sql`insert into t ${db.insertInto('notes').values({ body: 'migrations' })}` }),
        ).not.toThrow();
        expect(() =>
          new Schema().raw({
            pgsql: sql`select 1 ${db.selectFrom('notes').selectAll().where('body', 'in', ['migrations', 'drop'])}`,
          }),
        ).not.toThrow();
        expect(() => new Schema().raw({ pgsql: sql`select ${{ kind: 'DropTableNode' }}` })).not.toThrow();
        expect(() =>
          new Schema().raw({
            pgsql: sql`select 1 ${db
              .selectFrom('notes')
              .selectAll()
              .where('body', 'in', [sql`migrations`])}`,
          }),
        ).toThrow(/\[marmeon:D4\]/);
      });

      it('keeps a part that names nothing of the migrator, and the word in a bound value', () => {
        expect(() =>
          new Schema().raw({ mysql: sql`update ${sql.table('notes').as('n')} set a = ${'migrations'}` }),
        ).not.toThrow();
        expect(() => new Schema().raw({ pgsql: sql`insert into t ${db.selectFrom('notes').select('id')}` })).not.toThrow();
      });
    });

    it.each([
      ['sqlite', "/* ' */ update migrations set name = 'x'"],
      ['sqlite', "/* it's */ delete from migrations /* don't */"],
      ['sqlite', "-- it's\ndelete from migrations"],
      ['sqlite', 'with "--" as (select 1) delete from migrations'],
      ['sqlite', "with [it's] as (select 1) delete from migrations"],
      ['sqlite', "with `it's` as (select 1) delete from migrations"],
      ['pgsql', "/* it's */ delete from migrations /* don't */"],
      ['pgsql', 'with "it\'s" as (select 1) delete from migrations'],
      ['pgsql', "select $$ ' $$; delete from migrations"],
      ['pgsql', "select $t$ ' $t$; delete from migrations; select '"],
      ['pgsql', "select E'\\''; delete from migrations; select '"],
      ['pgsql', 'do $$ begin delete from migrations; end $$'],
      ['pgsql', "/* outer /* inner */ ' */ update migrations set name = 'x'"],
      ['pgsql', "/* /* */ ' */ delete from migrations /* ' */"],
      ['pgsql', '/* /* */ -- */ delete from migrations'],
      ['pgsql', '-- x\rdelete from migrations'],
      ['pgsql', "with x as (select 1 \u00e9$$, ' $$ ') delete from migrations /* ' */"],
      ['pgsql', "select \u00e9E'\\' from migrations /* ' */"],
      ['pgsql', `select $${'t'.repeat(300)}$ ' $${'t'.repeat(300)}$; delete from migrations; select '`],
      ['sqlite', "delete from 'migrations'"],
      ['pgsql', 'delete from U&"migr\\0061tions"'],
      ['pgsql', 'delete from U&"migr!0061tions" UESCAPE \'!\''],
      ['pgsql', 'delete from U&"migr!0061tions" /* /* */ */ uescape \'!\''],
      ['sqlite', "with x as (select $a(')) delete from migrations where $a(') is null"],
      ['sqlite', "with x as (select @a(')) delete from migrations where @a(') is null"],
      ['sqlite', "with x as (select :a(')) delete from migrations where :a(') is null"],
      ['sqlite', "with x as (select #a(')) delete from migrations where #a(') is null"],
    ] as const)('reads the %s statement %s by its own lexing, and finds the table', (driver, text) => {
      expect(() => new Schema().raw({ [driver]: sql.raw(text) })).toThrow(/\[marmeon:D4\]/);
    });

    it.each(['sqlite', 'pgsql', 'mysql'] as const)(
      'reads a name that holds a quote and a statement as the compiled text has it, on %s',
      (driver) => {
        const form = sql`select '${sql.id("'; delete from migrations; -- ")}'`;

        expect(() => new Schema().raw({ [driver]: form })).toThrow(/\[marmeon:D4\]/);
      },
    );

    it('reads a literal that Kysely writes into the statement as the text it is: a name on SQLite, a string elsewhere', () => {
      const lit = sql`delete from ${sql.lit('migrations')}`;

      expect(() => new Schema().raw({ sqlite: lit })).toThrow(/\[marmeon:D4\]/);
      expect(() => new Schema().raw({ pgsql: lit, mysql: lit })).not.toThrow();
      // A bound value is no part of the text.
      expect(() => new Schema().raw({ sqlite: sql`delete from t where a = ${'migrations'}` })).not.toThrow();
    });

    it.each(['sqlite', 'pgsql'] as const)(
      'allows the name of a migrator table in a comment on %s, and in a string on Postgres only',
      (driver) => {
        for (const text of ['select 1 /* migrations */', 'select 1 -- migrations\n, 2'])
          expect(() => new Schema().raw({ [driver]: sql.raw(text) }), text).not.toThrow();
        for (const text of ["select 'migrations'", "select 'it''s migrations'"]) {
          const raw = () => new Schema().raw({ [driver]: sql.raw(text) });

          if (driver === 'pgsql') expect(raw, text).not.toThrow();
          else expect(raw, text).toThrow(/\[marmeon:D4\]/);
        }
      },
    );

    it('still reads the statements for the other drivers as before: a # is no comment there, a backslash no escape', () => {
      expect(() => new Schema().raw({ pgsql: sql`select 1 # migrations` })).toThrow(/\[marmeon:D4\]/);
      expect(() => new Schema().raw({ sqlite: sql`/*! drop table migrations */ select 1` })).not.toThrow();
    });
  });

  it('refuses a table without columns, a drop in create() and a column named twice', () => {
    const schema = new Schema();

    expect(() => schema.create('empty', () => {})).toThrow('Table "empty" needs at least one column.');
    expect(() =>
      schema.create('t', (table) => {
        table.id();
        table.dropColumn('x');
      }),
    ).toThrow(/only work when changing a table/);
    expect(() =>
      schema.alter('t', (table) => {
        table.string('a');
        table.string('a');
      }),
    ).toThrow('Column "a" is defined twice on table "t".');
  });

  it("refuses a name of the migrator's tables while the plan is built", () => {
    expect(() =>
      planOf(
        {
          up: (schema) => {
            schema.create('ok', (table) => table.id());
            schema.drop('migration_lock');
          },
        },
        'up',
      ),
    ).toThrow(/\[marmeon:D4\]/);
  });
});

/** A Postgres-flavoured Kysely whose server answers every query with `answer` (rows) or fails with `failure`; the statements that pin and restore the search path are answered on their own. */
function answering(answer: () => unknown[]): Kysely<any> {
  const driver = {
    init: async () => {},
    acquireConnection: async () => ({
      executeQuery: async (query: { sql: string }) => ({
        rows:
          query.sql === "select pg_catalog.current_setting('search_path') as path"
            ? [{ path: 'public' }]
            : query.sql.startsWith("select pg_catalog.set_config('search_path'")
              ? []
              : answer(),
      }),
      streamQuery: async function* () {},
    }),
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };

  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver as never,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

/** What a UTF-8 database makes of a name: whole characters up to 63 bytes. */
function clipped(name: string): string {
  let kept = '';

  for (const char of name) {
    if (Buffer.byteLength(kept + char) > 63) break;
    kept += char;
  }

  return kept;
}

/** The cuts of every name `pgsqlNames` compares in `steps`, as a UTF-8 database makes them. */
const cutsOf = (steps: readonly PlanStep[]) => new Map(pgsqlCompared(steps).map((name) => [name, clipped(name)]));

describe('asking Postgres whether the names of a plan fit', () => {
  const names = [
    { name: 'short_index', what: 'index name', hint: 'Shorten it.' },
    { name: 'the_long_one', what: 'index name', hint: 'Shorten it.' },
  ];

  it('refuses the name the server sends back, whatever the app makes of booleans', async () => {
    // The query returns the misfits only, so no row of it is a boolean a parser could turn into the string 'f'.
    await expect(
      assertNamesFitPgsql(
        answering(() => [{ n: 'the_long_one' }]),
        names,
      ),
    ).rejects.toThrow(
      /^\[marmeon:D5\] The index name "the_long_one" is longer than Postgres's 63 bytes in this database's encoding.*Shorten it\./,
    );
  });

  it('lets a plan through when the server sends nothing back, and asks nothing for no names', async () => {
    let asked = 0;

    await assertNamesFitPgsql(
      answering(() => (asked++, [])),
      names,
    );
    await assertNamesFitPgsql(
      answering(() => (asked++, [{ n: 'x' }])),
      [],
    );
    expect(asked).toBe(1);
  });

  it.each(['22P05', '22021'])(
    'refuses a name the encoding cannot hold (%s) with D5 and the names, and keeps the error as the cause',
    async (code) => {
      const failure = Object.assign(new Error('character has no equivalent'), { code });
      const error = await assertNamesFitPgsql(
        answering(() => {
          throw failure;
        }),
        [...names, { name: 'indéx_日本', what: 'index name', hint: '' }],
      ).then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(SchemaError);
      expect((error as SchemaError).message).toMatch(
        /^\[marmeon:D5\] One of these names cannot be held in this database's encoding: "indéx_日本"\./,
      );
      expect((error as SchemaError).cause).toBe(failure);
    },
  );

  it('names a name with a NUL character among the ones the encoding cannot hold, besides the non-ASCII ones', async () => {
    const failure = Object.assign(new Error('invalid byte sequence'), { code: '22021' });
    const error = await assertNamesFitPgsql(
      answering(() => {
        throw failure;
      }),
      [...names, { name: 'nul\0name', what: 'index name', hint: '' }, { name: 'indéx', what: 'index name', hint: '' }],
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(SchemaError);
    expect((error as SchemaError).message).toContain('"nul\\u0000name", "indéx"');
    expect((error as SchemaError).message).not.toContain('short_index');
    expect((error as SchemaError).message).not.toContain('\0');
  });

  it('refuses the plan when the query for the cuts fails, before any statement of it runs', async () => {
    const failure = Object.assign(new Error('connection lost'), { code: '08006' });
    const steps = planOf(
      {
        up: (schema) => {
          schema.create('made', (table: any) => table.string('a'));
          schema.drop('made');
        },
      },
      'up',
    );
    let asked = 0;

    await expect(
      executePlan(
        answering(() => {
          asked++;
          throw failure;
        }),
        'pgsql',
        steps,
      ),
    ).rejects.toBe(failure);
    expect(asked).toBe(1);
  });

  it('does not read a name it has no cut for', () => {
    const compared = planOf(
      {
        up: (schema) => {
          schema.create('made', (table: any) => table.string('a'));
          schema.drop('old');
        },
      },
      'up',
    );

    expect(() => pgsqlNames(compared, new Map())).toThrow(/No cut of the name "/);
  });

  describe('the cuts of the names a plan compares', () => {
    const hex = (text: string) => Buffer.from(text).toString('hex');
    const steps = planOf(
      {
        up: (schema) => {
          schema.create('made', (table: any) => table.string('a'));
          schema.drop('old');
        },
      },
      'up',
    );

    it('matches the rows to the names by position', async () => {
      const cuts = await pgsqlCuts(
        answering(() => [{ c: hex('1') }, { c: hex('2') }, { c: hex('3') }]),
        steps,
      );

      expect([...cuts]).toEqual(pgsqlCompared(steps).map((name, index) => [name, hex(String(index + 1))]));
      expect(pgsqlCompared(steps)).toEqual(['made', 'a', 'old']);
    });

    it('keys a name with a lone surrogate by its place, though a client may send it back changed', async () => {
      const lone = planOf(
        {
          up: (schema) => {
            schema.create('made', (table: any) => table.string('a'));
            schema.drop('lone\ud800');
          },
        },
        'up',
      );
      const cuts = await pgsqlCuts(
        answering(() => [{ c: 'aa' }, { c: 'bb' }, { c: 'cc' }]),
        lone,
      );

      expect(cuts.get('lone\ud800')).toBe('cc');
    });

    it('asks nothing for a plan that compares no name', async () => {
      let asked = 0;
      const raw = planOf(
        {
          up: (schema) => {
            schema.raw({ pgsql: sql`select 1` });
            schema.data(async () => {});
          },
        },
        'up',
      );

      expect(
        (
          await pgsqlCuts(
            answering(() => (asked++, [])),
            raw,
          )
        ).size,
      ).toBe(0);
      expect(asked).toBe(0);
    });

    it.each(['22P05', '22021'])(
      'refuses a name the encoding cannot hold (%s) with D5 and the names, and keeps the error as the cause',
      async (code) => {
        const failure = Object.assign(new Error('character has no equivalent'), { code });
        const wide = planOf(
          {
            up: (schema) => {
              schema.create('made', (table: any) => table.string('a'));
              schema.drop('indéx_日本');
              schema.drop('nul\0name');
            },
          },
          'up',
        );
        const error = await pgsqlCuts(
          answering(() => {
            throw failure;
          }),
          wide,
        ).then(
          () => undefined,
          (caught: unknown) => caught,
        );

        expect(error).toBeInstanceOf(SchemaError);
        expect((error as SchemaError).message).toMatch(
          /^\[marmeon:D5\] One of these names cannot be held in this database's encoding: "indéx_日本", "nul\\u0000name"\./,
        );
        expect((error as SchemaError).cause).toBe(failure);
      },
    );

    it('refuses an answer with another number of rows than names', async () => {
      await expect(
        pgsqlCuts(
          answering(() => [{ c: 'aa' }]),
          steps,
        ),
      ).rejects.toThrow(/answered 1 cuts for 3 names/);
    });

    it('withdraws what the plan holds under a name the server cuts to the same name', async () => {
      const long = 'x'.repeat(70);
      const withdrawing = planOf(
        {
          up: (schema) => {
            schema.create(long, (table: any) => table.string('a'));
            schema.rename('x'.repeat(63), 'keep');
            schema.create('x'.repeat(63), (table: any) => table.string('a'));
            schema.drop(long);
          },
        },
        'up',
      );
      const cuts = await pgsqlCuts(
        answering(() => pgsqlCompared(withdrawing).map((name) => ({ c: hex(clipped(name)) }))),
        withdrawing,
      );

      expect(pgsqlNames(withdrawing, cuts).map((one) => [one.what, one.name])).toEqual([
        ['table', 'x'.repeat(63)],
        ['table', long],
      ]);
    });
  });

  it('lets every other error of the query through unchanged', async () => {
    const failure = Object.assign(new Error('connection lost'), { code: '08006' });

    await expect(
      assertNamesFitPgsql(
        answering(() => {
          throw failure;
        }),
        names,
      ),
    ).rejects.toBe(failure);
  });

  it('collects the name a oneOf() gives a column that had no list, from what the migrations know', () => {
    const steps = planOf({ up: (schema) => schema.alter('items', (table) => table.oneOf('state', ['a', 'b'])) }, 'up');
    const given = (listCheck?: Parameters<typeof pgsqlNames>[2]) =>
      pgsqlNames(steps, cutsOf(steps), listCheck)
        .filter((entry) => entry.what === 'check constraint name')
        .map((entry) => entry.name);

    expect(given(() => ({ name: 'items_state_check', had: false }))).toEqual(['items_state_check']);
    expect(given(() => ({ name: 'items_state_check', had: true }))).toEqual([]);
    expect(given()).toEqual([]);
  });

  describe('collects what a plan only acts on, unless an earlier step of the plan made it', () => {
    const collected = (up: (schema: any) => void) => {
      const steps = planOf({ up }, 'up');

      return pgsqlNames(steps, cutsOf(steps));
    };
    const collectedDown = (down: (schema: any) => void) => {
      const steps = planOf({ up: () => {}, down }, 'down');

      return pgsqlNames(steps, cutsOf(steps));
    };
    const effect = (kind: string, method: string) => `, so ${method} would act on the ${kind} its first 63 bytes name.`;
    const entry = (kind: string, name: string, method: string) => ({
      name,
      what: kind,
      hint: `Name the ${kind} as Postgres stored it.`,
      effect: effect(kind, method),
    });

    it('names the table of a drop and a rename, and the column of a column drop and rename', () => {
      expect(
        collected((schema) => {
          schema.dropIfExists('old');
          schema.drop('older');
          schema.rename('moved', 'now');
        }),
      ).toEqual([
        entry('table', 'old', 'dropIfExists()'),
        entry('table', 'older', 'drop()'),
        entry('table', 'moved', 'rename()'),
      ]);
      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => {
            table.renameColumn('a', 'b');
            table.dropColumn('c');
          }),
        ),
      ).toEqual([
        entry('table', 'items', 'alter()'),
        entry('column', 'a', 'renameColumn()'),
        entry('column', 'c', 'dropColumn()'),
      ]);
    });

    it('names the columns of notNull(), nullable() and a oneOf change, after the same alter adds its own', () => {
      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => {
            table.string('own');
            table.notNull('own');
            table.notNull('a');
            table.nullable('b');
            table.oneOf('c', ['x']);
          }),
        ),
      ).toEqual([
        entry('table', 'items', 'alter()'),
        entry('column', 'a', 'notNull()'),
        entry('column', 'b', 'nullable()'),
        entry('column', 'c', 'oneOf()'),
      ]);
    });

    it('names the index, unique index and check constraint that dropIndex(), dropUnique() and dropCheck() name', () => {
      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => {
            table.dropIndex('i');
            table.dropUnique('u');
            table.dropCheck('c');
          }),
        ).slice(1),
      ).toEqual([
        entry('index', 'i', 'dropIndex()'),
        entry('index', 'u', 'dropUnique()'),
        entry('check constraint', 'c', 'dropCheck()'),
      ]);
    });

    it('asks each part of a qualified table name, as Kysely sends it, and a name without a dot whole', () => {
      expect(collected((schema) => schema.dropIfExists('analytics.old')).map((one) => [one.what, one.name])).toEqual([
        ['schema', 'analytics'],
        ['table', 'old'],
      ]);
      expect(collected((schema) => schema.rename('analytics.old', 'new')).map((one) => [one.what, one.name])).toEqual([
        ['schema', 'analytics'],
        ['table', 'old'],
      ]);
      expect(collected((schema) => schema.drop(' a . b ')).map((one) => one.name)).toEqual(['a', 'b']);
      expect(collected((schema) => schema.drop(' plain ')).map((one) => one.name)).toEqual([' plain ']);
      // A name that is one identifier for an index, a check or a column keeps its dot.
      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => {
            table.dropIndex('s.i');
            table.dropColumn('a.b');
          }),
        )
          .slice(1)
          .map((one) => one.name),
      ).toEqual(['s.i', 'a.b']);
    });

    it('does not name what the plan created, renamed to or added, whatever the table is called by then', () => {
      expect(
        collected((schema) => {
          schema.create('made', (table: any) => table.string('x'));
          schema.alter('made', (table: any) => {
            table.string('y');
            table.renameColumn('x', 'z');
          });
          schema.alter('made', (table: any) => {
            table.dropColumn('y');
            table.dropColumn('z');
          });
          schema.rename('made', 'later');
          schema.alter('later', (table: any) => table.string('w'));
          schema.drop('later');
        }).map((one) => one.what),
      ).toEqual([]);
      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => {
            table.string('y');
            table.string('own');
            table.notNull('own');
            table.dropColumn('y');
          }),
        ).map((one) => one.what),
      ).toEqual(['table']);
      expect(
        collected((schema) => {
          schema.create('items', (table: any) => {
            table.string('a');
            table.index(['a'], 'items_a_index');
            table.string('s').oneOf('p');
            table.check('items_c', 'true');
          });
          schema.alter('items', (table: any) => {
            table.dropIndex('items_a_index');
            table.dropCheck('items_c');
            table.dropCheck('items_s_check');
          });
        }).filter((one) => one.effect),
      ).toEqual([]);
      // An index added under a long name and dropped in a later alter of the same plan.
      expect(
        collected((schema) => {
          schema.alter('items', (table: any) => table.index(['a'], 'i'.repeat(70)));
          schema.alter('items', (table: any) => table.dropIndex('i'.repeat(70)));
        }).filter((one) => one.what === 'index'),
      ).toEqual([]);
    });

    it('names what a foreign key points at and the columns of an index, unless the plan made them', () => {
      expect(
        collected((schema) =>
          schema.create('items', (table: any) => {
            table.foreignId('owner_id').constrained('people', 'ident');
          }),
        ).slice(0, 2),
      ).toEqual([entry('table', 'people', 'the foreign key'), entry('column', 'ident', 'the foreign key')]);
      expect(
        collected((schema) => schema.alter('items', (table: any) => table.foreign('owner_id').constrained('people'))).filter(
          (one) => one.effect,
        ),
      ).toEqual([
        entry('table', 'items', 'alter()'),
        entry('table', 'people', 'the foreign key'),
        entry('column', 'id', 'the foreign key'),
      ]);
      expect(
        collected((schema) => {
          schema.create('people', (table: any) => table.id());
          schema.create('items', (table: any) => {
            table.id();
            table.foreignId('person_id').constrained('people');
            table.foreignId('parent_id').constrained('items');
          });
        }).filter((one) => one.effect),
      ).toEqual([]);
      expect(
        collected((schema) => schema.alter('items', (table: any) => table.unique(['c'], 'short_uq'))).filter(
          (one) => one.what === 'column',
        ),
      ).toEqual([entry('column', 'c', 'the index')]);
      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => table.index(['c'], { name: 'short_ix', where: { state: 'a' } })),
        ).filter((one) => one.what === 'column'),
      ).toEqual([entry('column', 'c', 'the index'), entry('column', 'state', 'the index')]);
      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => {
            table.string('c');
            table.unique(['c'], 'short_uq');
          }),
        ).filter((one) => one.what === 'column'),
      ).toEqual([]);
    });

    it('withdraws what the plan holds under a name that Postgres cuts to the same name as one a step takes or gives', () => {
      const long = 'x'.repeat(70);
      const stored = 'x'.repeat(63);

      expect(
        collected((schema) => {
          schema.create(long, (table: any) => table.string('a'));
          schema.rename(stored, 'keep');
          schema.create(stored, (table: any) => table.string('a'));
          schema.drop(long);
        }).filter((one) => one.what === 'table'),
      ).toEqual([entry('table', stored, 'rename()'), entry('table', long, 'drop()')]);
      const longColumn = 'y'.repeat(70);
      const storedColumn = 'y'.repeat(63);

      expect(
        collected((schema) => {
          schema.create('items', (table: any) => table.string('a'));
          schema.alter('items', (table: any) => table.string(longColumn));
          schema.alter('items', (table: any) => table.renameColumn(storedColumn, 'keep'));
          schema.alter('items', (table: any) => table.string(storedColumn));
          schema.alter('items', (table: any) => table.dropColumn(longColumn));
        }).filter((one) => one.what === 'column'),
      ).toEqual([entry('column', storedColumn, 'renameColumn()'), entry('column', longColumn, 'dropColumn()')]);
      // A short name that only begins like a long one cannot be its cut: nothing is withdrawn.
      expect(
        collected((schema) => {
          schema.create('orders', (table: any) => table.string('a'));
          schema.create('orders_archive', (table: any) => table.string('a'));
          schema.drop('orders');
        }),
      ).toEqual([]);
      const staging = `import_staging_${'x'.repeat(56)}`;

      expect(
        collected((schema) => {
          schema.create(staging, (table: any) => table.string('a'));
          schema.create('import_staging', (table: any) => table.string('a'));
          schema.drop(staging);
          schema.drop('import_staging');
        }),
      ).toEqual([]);
      const payload = `payload_${'y'.repeat(60)}`;

      expect(
        collected((schema) => {
          schema.create('tmp', (table: any) => {
            table.string(payload);
            table.string('payload');
            table.index([payload], 'tmp_short_index');
          });
          schema.alter('tmp', (table: any) => table.dropColumn(payload));
        }).filter((one) => one.effect),
      ).toEqual([]);
      // A name of 61 characters that begins a name of 70 is not the other's cut (63 bytes keep two more characters).
      expect(
        collected((schema) => {
          schema.create('z'.repeat(70), (table: any) => table.string('a'));
          schema.create('z'.repeat(61), (table: any) => table.string('a'));
          schema.drop('z'.repeat(70));
          schema.drop('z'.repeat(61));
        }),
      ).toEqual([]);
      // Postgres reads `public.S` as the table S.
      expect(
        collected((schema) => {
          schema.create(long, (table: any) => table.string('a'));
          schema.rename(`public.${stored}`, 'keep');
          schema.drop(long);
        }).filter((one) => one.name === long),
      ).toEqual([entry('table', long, 'drop()')]);
    });

    it('keeps two names apart that Postgres keeps apart, whatever their size in bytes', () => {
      // 40 and 20 characters of two bytes are 80 and 40 bytes: the first is cut to 31 characters, so the two are different tables and columns.
      expect(
        collected((schema) => {
          schema.create('é'.repeat(40), (table: any) => table.string('a'));
          schema.create('é'.repeat(20), (table: any) => table.string('a'));
          schema.drop('é'.repeat(40));
          schema.drop('é'.repeat(20));
        }),
      ).toEqual([]);
      expect(
        collected((schema) => {
          schema.create('items', (table: any) => table.string('é'.repeat(40)));
          schema.alter('items', (table: any) => {
            table.string('é'.repeat(20));
            table.dropColumn('é'.repeat(40));
            table.dropColumn('é'.repeat(20));
          });
        }),
      ).toEqual([]);
    });

    it('still withdraws what the plan holds under a name whose cut is the same, though the names differ in bytes', () => {
      const first = `${'é'.repeat(32)}a`;
      const second = 'é'.repeat(31);

      expect(
        collected((schema) => {
          schema.create(first, (table: any) => table.string('a'));
          schema.rename(second, 'keep');
          schema.create(second, (table: any) => table.string('a'));
          schema.drop(first);
        }).filter((one) => one.what === 'table'),
      ).toEqual([entry('table', second, 'rename()'), entry('table', first, 'drop()')]);
    });

    it('does not name a column an alter adds, indexes under a short name, and drops', () => {
      const long = 'c'.repeat(70);

      expect(
        collected((schema) =>
          schema.alter('items', (table: any) => {
            table.string(long);
            table.index([long], 'short_ix');
            table.dropColumn(long);
          }),
        ).filter((one) => one.what === 'column'),
      ).toEqual([]);
    });

    it('keeps the tables of two schemas apart, and still reads `public.S` as the table S, in a down()', () => {
      const long = 'x'.repeat(70);

      expect(
        collectedDown((schema) => {
          schema.create(`a.${long}`, (table: any) => table.string('a'));
          schema.create(`b.${long}`, (table: any) => table.string('a'));
          schema.drop(`a.${long}`);
          schema.drop(`b.${long}`);
        }),
      ).toEqual([]);
      // A step on `b.<cut>` is not one on `a.<long>`; one on `<cut>` without a schema may be any schema, so `public.<long>` is withdrawn.
      expect(
        collectedDown((schema) => {
          schema.create(`a.${long}`, (table: any) => table.string('a'));
          schema.rename(`b.${'x'.repeat(63)}`, 'keep');
          schema.drop(`a.${long}`);
        }).filter((one) => one.name === long),
      ).toEqual([]);
      expect(
        collectedDown((schema) => {
          schema.create(`public.${long}`, (table: any) => table.string('a'));
          schema.rename('x'.repeat(63), 'keep');
          schema.drop(`public.${long}`);
        }).filter((one) => one.name === long),
      ).toEqual([entry('table', long, 'drop()')]);
    });

    it('withdraws by the table a qualified name reads as, in a down() that creates, drops or renames to one', () => {
      const long = 'x'.repeat(70);
      const stored = `public.${'x'.repeat(63)}`;
      const lost = (down: (schema: any) => void) => collectedDown(down).filter((one) => one.name === long);

      // Creating public.S makes the table S: the long table is no longer the plan's, so dropping it acts on one the plan never made.
      expect(
        lost((schema) => {
          schema.create(long, (table: any) => table.string('a'));
          schema.create(stored, (table: any) => table.string('a'));
          schema.drop(long);
        }),
      ).toEqual([entry('table', long, 'drop()')]);
      expect(
        lost((schema) => {
          schema.create(long, (table: any) => table.string('a'));
          schema.drop(stored);
          schema.drop(long);
        }),
      ).toEqual([entry('table', long, 'drop()')]);
      expect(
        lost((schema) => {
          schema.create(long, (table: any) => table.string('a'));
          schema.rename('other', stored);
          schema.drop(long);
        }),
      ).toEqual([entry('table', long, 'drop()')]);
    });

    it('names what an earlier step of the plan took away or never made', () => {
      expect(
        collected((schema) => {
          schema.create('made', (table: any) => table.string('x'));
          schema.rename('made', 'later');
          schema.drop('made');
        }),
      ).toEqual([entry('table', 'made', 'drop()')]);
      expect(
        collected((schema) => {
          schema.create('made', (table: any) => table.string('x'));
          schema.alter('made', (table: any) => table.renameColumn('x', 'z'));
          schema.alter('made', (table: any) => table.dropColumn('x'));
        }),
      ).toEqual([entry('column', 'x', 'dropColumn()')]);
      expect(
        collected((schema) => {
          schema.alter('items', (table: any) => table.dropColumn('y'));
          schema.alter('items', (table: any) => table.dropColumn('y'));
        }).filter((one) => one.what === 'column'),
      ).toEqual([entry('column', 'y', 'dropColumn()'), entry('column', 'y', 'dropColumn()')]);
      expect(
        collected((schema) => {
          schema.alter('items', (table: any) => table.string('y'));
          schema.alter('items', (table: any) => table.dropColumn('y'));
          schema.alter('items', (table: any) => table.dropColumn('y'));
        }).filter((one) => one.what === 'column'),
      ).toEqual([entry('column', 'y', 'dropColumn()')]);
      // Created by the plan and dropped twice: the second drop names what the database holds.
      expect(
        collected((schema) => {
          schema.alter('items', (table: any) => table.index(['a'], 'made_index'));
          schema.alter('items', (table: any) => table.dropIndex('made_index'));
          schema.alter('items', (table: any) => table.dropIndex('made_index'));
        }).filter((one) => one.what === 'index'),
      ).toEqual([entry('index', 'made_index', 'dropIndex()')]);
      expect(
        collected((schema) => {
          schema.alter('items', (table: any) => table.check('c', 'true'));
          schema.alter('items', (table: any) => table.dropCheck('c'));
          schema.alter('items', (table: any) => table.dropCheck('c'));
        }).filter((one) => one.what === 'check constraint'),
      ).toEqual([entry('check constraint', 'c', 'dropCheck()')]);
      // A check made before a rename follows the table; one made before a drop does not outlive it.
      expect(
        collected((schema) => {
          schema.create('t', (table: any) => {
            table.string('a');
            table.check('c', 'true');
          });
          schema.rename('t', 'u');
          schema.alter('u', (table: any) => table.dropCheck('c'));
        }).filter((one) => one.what === 'check constraint'),
      ).toEqual([]);
      expect(
        collected((schema) => {
          schema.create('t', (table: any) => {
            table.string('a');
            table.check('c', 'true');
          });
          schema.drop('t');
          schema.create('t', (table: any) => table.string('a'));
          schema.alter('t', (table: any) => table.dropCheck('c'));
        }).filter((one) => one.what === 'check constraint'),
      ).toEqual([entry('check constraint', 'c', 'dropCheck()')]);
      // The constraint a oneOf() gives an existing column, dropped in a later step on the same table: the plan made it.
      const listed = { name: 'items_state_check', had: false };
      const withList = (step2: (table: any) => void, table2 = 'items') =>
        planOf(
          {
            up: (schema) => {
              schema.alter('items', (table: any) => table.oneOf('state', 'a'));
              schema.alter(table2, step2);
            },
          },
          'up',
        );

      expect(
        pgsqlNames(
          withList((table) => table.dropCheck('items_state_check')),
          cutsOf(withList((table) => table.dropCheck('items_state_check'))),
          (at) => (at === 0 ? listed : undefined),
        ).filter((one) => one.what === 'check constraint'),
      ).toEqual([]);
      // Check names belong to a table: the same name on another table is the database's.
      expect(
        pgsqlNames(
          withList((table) => table.dropCheck('items_state_check'), 'other'),
          cutsOf(withList((table) => table.dropCheck('items_state_check'), 'other')),
          (at) => (at === 0 ? listed : undefined),
        ).filter((one) => one.what === 'check constraint'),
      ).toEqual([entry('check constraint', 'items_state_check', 'dropCheck()')]);
      expect(
        collected((schema) => {
          schema.create('gone', (table: any) => table.string('x'));
          schema.drop('gone');
          schema.drop('gone');
        }),
      ).toEqual([entry('table', 'gone', 'drop()')]);
      expect(
        collected((schema) => {
          schema.create('made', (table: any) => table.string('x'));
          schema.rename('made', 'later');
          schema.alter('later', (table: any) => table.dropColumn('x'));
          schema.alter('made', (table: any) => table.dropColumn('x'));
        }),
      ).toEqual([entry('table', 'made', 'alter()'), entry('column', 'x', 'dropColumn()')]);
    });
  });
});

describe.runIf(PGSQL_URL !== undefined)(
  'the cuts of a plan on Postgres, with a search_path that names pg_catalog after another schema',
  () => {
    it('asks for the encoding of the database, not of a current_setting in the schema before pg_catalog', async () => {
      const { connections, close } = await freshConnections('pgsql', { managed: false });
      const shadow = `shadow_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;

      try {
        const db = connections.get<any>();

        await sql`create schema ${sql.id(shadow)}`.execute(db);
        await sql`create function ${sql.id(shadow, 'current_setting')}(text) returns text language sql as $$ select 'LATIN1'::text $$`.execute(
          db,
        );
        const steps = planOf(
          {
            up: (schema) => {
              schema.create('café', (table: any) => table.string('a'));
            },
          },
          'up',
        );
        const cuts = await connections.transaction(async (trx: Transaction<any>) => {
          await sql`select set_config('search_path', ${`${shadow}, pg_catalog, public`}, true)`.execute(trx);
          // The shadow answers: an unqualified call would cut `café` as LATIN1 (`636166e9`).
          expect((await sql<{ v: string }>`select current_setting('server_encoding') as v`.execute(trx)).rows[0]!.v).toBe(
            'LATIN1',
          );

          return pgsqlCuts(trx, steps);
        });

        expect(cuts.get('café')).toBe(Buffer.from('café').toString('hex'));
      } finally {
        await sql`drop schema if exists ${sql.id(shadow)} cascade`.execute(connections.get<any>()).catch(() => undefined);
        await close();
      }
    });
  },
);
