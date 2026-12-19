import { Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDatabase, MYSQL_URL } from './__fixtures__/databases.ts';
import { createMysqlDialect } from './mysql.ts';
import {
  foldIdentifier,
  requireMysqlStoreTables,
  requireMysqlTableKeys,
  requireMysqlTables,
  type MysqlStoreTable,
  type MysqlTableShape,
} from './mysql-table-shape.ts';

// Runs in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL; the file is skipped without it. What `requireMysqlTables` does for the stores of the cache and the sessions is
// tested with their stores; this file tests what it does for a table with a generated id and for a table with a later migration, and `requireMysqlStoreTables`.
const FEATURE = { what: 'X=database', command: 'marmeon make:x-table' };

/** A table with an AUTO_INCREMENT id, and optionally what a later migration adds: a column and the index on it. */
const SHAPE: MysqlTableShape = {
  table: 'things',
  columns: [
    { name: 'id', type: 'bigint', nullable: false, text: false, autoIncrement: true },
    { name: 'name', type: 'varchar(100)', nullable: false, text: true },
  ],
  unique: ['id'],
  indexes: [['name']],
  added: { columns: [{ name: 'rank', type: 'int', nullable: false, text: false, default: '0' }], indexes: [['name', 'rank']] },
};
const BASE =
  'create table things (id bigint not null auto_increment primary key, name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))';

describe.runIf(MYSQL_URL !== undefined)('requireMysqlTables, for a table with a generated id and a later migration', () => {
  let drop: () => Promise<void>;
  let db: Kysely<any>;

  beforeAll(async () => {
    const fresh = await freshDatabase('mysql', { managed: false });

    drop = fresh.drop;
    db = new Kysely<any>({ dialect: createMysqlDialect({ url: (fresh.options as { url: string }).url, poolMax: 1 }) });
  });
  afterAll(async () => {
    await db.destroy();
    await drop();
  });

  /** The table `statements` leave, judged against `shape`: the message of the refusal, or `undefined` when it passes. */
  const judged = async (statements: string[], shape: MysqlTableShape = SHAPE) => {
    await sql.raw('drop table if exists things').execute(db);
    for (const statement of statements) await sql.raw(statement).execute(db);

    return requireMysqlTables(db, [shape], FEATURE).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
  };

  it('accepts an AUTO_INCREMENT column that the shape says is one, and exactly that', async () => {
    expect(await judged([BASE])).toBeUndefined();
    expect(
      await judged([
        'create table things (id bigint not null primary key, name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))',
      ]),
    ).toContain('has the column id without AUTO_INCREMENT');
    expect(await judged([BASE, 'alter table things modify id bigint not null auto_increment invisible'])).toContain(
      'has the column id with the extra',
    );
  });

  it('refuses an AUTO_INCREMENT column that the shape does not say is one, as before', async () => {
    const plain: MysqlTableShape = {
      ...SHAPE,
      columns: [{ name: 'id', type: 'bigint', nullable: false, text: false }, SHAPE.columns[1]!],
    };

    expect(await judged([BASE], plain)).toContain('has the column id, which is AUTO_INCREMENT');
  });

  it('gives the statement that makes a column AUTO_INCREMENT again, and it runs', async () => {
    const message = (await judged([
      'create table things (id bigint not null primary key, name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))',
    ]))!;
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

    expect(statement).toBe('alter table things modify `id` bigint not null auto_increment');
    await sql.raw(statement).execute(db);
    expect(
      await requireMysqlTables(db, [SHAPE], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
  });

  it('judges a table with a later migration against the shape with it when it has the column or an index on it, and against the shape without it otherwise', async () => {
    expect(await judged([BASE])).toBeUndefined();
    expect(
      await judged([BASE, 'alter table things add column `rank` int not null default 0, add index (name, `rank`)']),
    ).toBeUndefined();
  });

  it('refuses a table with part of what the later migration adds, whichever part', async () => {
    expect(await judged([BASE, 'alter table things add column `rank` int not null default 0'])).toContain(
      'has no index on name, rank, which the migration creates',
    );
    // The column goes, the index stays (on name alone, as MySQL shrinks it): that is an index the shape without the later migration does not have.
    expect(
      await judged([
        BASE,
        'alter table things add column `rank` int not null default 0, add index (name, `rank`)',
        'alter table things drop column `rank`',
      ]),
    ).toContain('that the migration does not create');
    expect(await judged([BASE, 'alter table things add index (name, id)'])).toContain(
      'has an index, name_2, on `name`, `id`, that the migration does not create',
    );
  });

  it('keeps the messages and statements of a table without a later migration as they were', async () => {
    const plain: MysqlTableShape = { table: SHAPE.table, columns: SHAPE.columns, unique: SHAPE.unique, indexes: SHAPE.indexes };

    expect(await judged([BASE, 'alter table things add column note text'], plain)).toContain(
      'has a column, note, that the migration does not create',
    );
    expect(await judged([BASE, 'alter table things add column `rank` int not null default 0'], plain)).toContain(
      'has a column, rank, that the migration does not create',
    );
  });

  it('names a column that differs from a column of the shape only in case, and renames it instead of dropping it', async () => {
    const message = (await judged([BASE, 'alter table things rename column name to Name']))!;

    expect(message).toContain('has the column Name, which is the column name of the migration under another case');
    expect(message).not.toContain('drop column');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

    expect(statement).toBe('alter table things rename column `Name` to `name`');
    await sql.raw(statement).execute(db);
    expect(
      await requireMysqlTables(db, [SHAPE], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
  });

  it('reports a missing column of the shape before an unknown column, so that the unknown one is never dropped while its data is the missing one', async () => {
    const message = (await judged([
      BASE,
      'alter table things drop index name, change column name title varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null',
      'alter table things add index (title)',
    ]))!;

    expect(message).toContain('has no column name');
    expect(message).toContain('add column `name`');
  });

  it('says of an unknown column that its data goes with it, and still prints the statement that drops it', async () => {
    const message = (await judged([BASE, 'alter table things add column note text']))!;

    expect(message).toContain(
      'has a column, note, that the migration does not create. Dropping it loses its data: move the data first if it matters',
    );
    expect(/To make it so, run (.+)\.$/.exec(message)![1]).toBe('alter table things drop column `note`');
  });

  it('renames an AUTO_INCREMENT column that differs from the id only in case, never drops it', async () => {
    const message = (await judged([BASE, 'alter table things rename column id to ID']))!;

    expect(message).toContain('has the column ID, which is the column id of the migration under another case');
    expect(message).not.toContain('drop column');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

    expect(statement).toBe('alter table things rename column `ID` to `id`');
    await sql.raw(statement).execute(db);
    expect(
      await requireMysqlTables(db, [SHAPE], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
  });

  it('names a missing id before an AUTO_INCREMENT column of another name, and warns before its drop', async () => {
    const message = (await judged([BASE, 'alter table things change column id job_id bigint not null auto_increment']))!;

    expect(message).toContain('has no column id');
    expect(message).not.toContain('drop column `job_id`');
  });

  it('warns before the drop of a generated column the shape does not have', async () => {
    const message = (await judged([BASE, 'alter table things add column gen int generated always as (1) virtual']))!;

    expect(message).toContain('has a column, gen, that the migration does not create. Dropping it loses its data');
  });

  it('prints, for a missing AUTO_INCREMENT key column, a statement MySQL accepts: the column is the primary key as it is added', async () => {
    const message = (await judged([
      'create table things (name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, index (name))',
    ]))!;

    expect(message).toContain('has no column id');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

    expect(statement).toBe('alter table things add column `id` bigint not null auto_increment primary key');
    await sql.raw(statement).execute(db);
    expect(
      await requireMysqlTables(db, [SHAPE], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
  });

  it('says of a missing AUTO_INCREMENT column that the column that holds it can be renamed instead', async () => {
    const message = (await judged([BASE, 'alter table things change column id job_id bigint not null auto_increment']))!;

    expect(message).toContain('has no column id (or rename the column that holds it)');
  });

  const settle = async (message: string, expected: string) => {
    expect(message).not.toContain('drop column');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

    expect(statement).toBe(expected);
    await sql.raw(statement).execute(db);
    expect(
      await requireMysqlTables(db, [SHAPE], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
  };
  const WITH_RANK = `${BASE.slice(0, -1)}, \`rank\` int not null default 0, index (name, \`rank\`))`;

  it('recognises a case variant of the column a later migration adds, and renames it', async () => {
    const message = (await judged([
      'create table things (id bigint not null auto_increment primary key, name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, `Rank` int not null default 0, index (name, `Rank`), index (name))',
    ]))!;

    expect(message).toContain('has the column Rank, which is the column rank of the migration under another case');
    await settle(message, 'alter table things rename column `Rank` to `rank`');
  });

  it('renames a column MySQL takes for the same name though JavaScript lower-cases it differently: İD for id, and the Kelvin sign in rank', async () => {
    const dotted = `${String.fromCodePoint(0x130)}D`;
    const first = (await judged([BASE, `alter table things rename column id to \`${dotted}\``]))!;

    expect(first).toContain(`has the column ${dotted}, which is the column id of the migration under another case`);
    await settle(first, `alter table things rename column \`${dotted}\` to \`id\``);
    const kelvin = `ran${String.fromCodePoint(0x212a)}`;
    const second = (await judged([WITH_RANK, `alter table things rename column \`rank\` to \`${kelvin}\``]))!;

    expect(second).toContain(`has the column ${kelvin}, which is the column rank of the migration under another case`);
    await settle(second, `alter table things rename column \`${kelvin}\` to \`rank\``);
  });

  it('folds names as MySQL compares them: the pairs it calls the same fold equal, the pairs it keeps apart fold apart', () => {
    const c = (...points: number[]) => String.fromCodePoint(...points);
    const same: [string, string][] = [
      ['id', 'ID'],
      ['id', `${c(0x130)}d`],
      ['k', c(0x212a)],
      ['a', 'A'],
      [c(0xe9), c(0xc9)],
      [c(0x3c3), c(0x3a3)],
      [c(0xc5), c(0x212b)],
      [c(0x3a9), c(0x2126)],
      [c(0x1c4), c(0x1c5)],
      [c(0x1c5), c(0x1c6)],
    ];
    const apart: [string, string][] = [
      ['i', c(0x131)],
      ['ss', c(0xdf)],
      [c(0xdf), c(0x1e9e)],
      [c(0x3c3), c(0x3c2)],
      ['s', c(0x17f)],
      [c(0x65, 0x301), c(0xe9)],
      [c(0x130), c(0x131)],
      [c(0x23a), c(0x2c65)],
      [c(0x370), c(0x371)],
    ];

    for (const [a, b] of same) expect(foldIdentifier(a), `${a} ${b}`).toBe(foldIdentifier(b));
    for (const [a, b] of apart) expect(foldIdentifier(a), `${a} ${b}`).not.toBe(foldIdentifier(b));
  });

  it('folds every character of the basic plane as MySQL does: its comparison of identifiers and the fold agree on which characters are one', async () => {
    const { rows } = await sql<{
      cp: number;
      weight: string;
    }>`with recursive n(cp) as (select 1 union all select cp + 1 from n where cp < 65535)
      select /*+ SET_VAR(cte_max_recursion_depth = 70000) */ cp as cp, hex(weight_string(convert(char(cp using ucs2) using utf8mb3) collate utf8mb3_tolower_ci)) as weight from n where cp not between 55296 and 57343`.execute(
      db,
    );
    const byWeight = new Map<string, Set<string>>();

    for (const row of rows) {
      const folded = foldIdentifier(String.fromCodePoint(Number(row.cp)));

      byWeight.set(row.weight, (byWeight.get(row.weight) ?? new Set()).add(folded));
    }

    expect(
      [...byWeight.values()].filter((folds) => folds.size > 1),
      'characters MySQL calls one that fold apart',
    ).toEqual([]);
    const byFold = new Map<string, Set<string>>();

    for (const row of rows)
      byFold.set(
        foldIdentifier(String.fromCodePoint(Number(row.cp))),
        (byFold.get(foldIdentifier(String.fromCodePoint(Number(row.cp)))) ?? new Set()).add(row.weight),
      );
    expect(
      [...byFold.values()].filter((weights) => weights.size > 1),
      'characters that fold alike that MySQL keeps apart',
    ).toEqual([]);
  }, 60_000);

  it('refuses a functional index (a key part without a column) on a table that has a later migration, as an index the migration does not create', async () => {
    const message = (await judged([BASE, 'alter table things add index things_functional ((length(name)))']))!;

    expect(message).toContain('has an index, things_functional, on <expression>, that the migration does not create');
  });

  it('holds an index that the shape names to that name, and leaves an index the shape does not name to its columns', async () => {
    const named: MysqlTableShape = { ...SHAPE, indexes: [{ columns: ['name'], name: 'things_by_name' }] };
    const message = (await judged([BASE], named))!;

    expect(message).toContain('has the index name on `name`, which the migration names things_by_name');
    await sql.raw(/To make it so, run (.+)\.$/.exec(message)![1]!).execute(db);
    expect(
      await requireMysqlTables(db, [named], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
    expect(
      await requireMysqlTables(db, [SHAPE], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
    await sql.raw('alter table things drop index things_by_name').execute(db);
    const missing = (await requireMysqlTables(db, [named], FEATURE).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    ))!;

    expect(missing).toContain('run alter table things add index `things_by_name` (`name`)');
  });

  it('refuses an invisible index that the shape names, with the statement that makes it visible, and an invisible one it does not name passes', async () => {
    const named: MysqlTableShape = { ...SHAPE, indexes: [{ columns: ['name'], name: 'things_by_name' }] };
    const message = (await judged(
      [BASE, 'alter table things rename index name to things_by_name', 'alter table things alter index things_by_name invisible'],
      named,
    ))!;

    expect(message).toContain('has the index things_by_name, which is invisible');
    const statement = /To make it so, run (.+)\.$/.exec(message)![1]!;

    expect(statement).toBe('alter table things alter index `things_by_name` visible');
    await sql.raw(statement).execute(db);
    expect(
      await requireMysqlTables(db, [named], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
    ).toBeUndefined();
    await sql.raw('alter table things alter index things_by_name invisible').execute(db);
    expect(
      await requireMysqlTables(db, [SHAPE], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      ),
      'a shape that names no index',
    ).toBeUndefined();
  });

  // A table whose migration declares no primary key, on a server that generates one (`sql_generate_invisible_primary_key`): the pool has one connection, so the session setting holds for the statements below.
  describe('a table without a primary key of its own, on a server that generates one', () => {
    const UNKEYED: MysqlTableShape = {
      table: 'things',
      columns: [
        { name: 'name', type: 'varchar(100)', nullable: false, text: true },
        { name: 'n', type: 'int', nullable: false, text: false },
      ],
      unique: ['name', 'n'],
      indexes: [],
    };
    const KEYED: MysqlTableShape = { ...UNKEYED, generatedKey: true };
    const COLUMNS = 'name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null, n int not null';
    const generated = async (statements: string[], shape: MysqlTableShape = KEYED) => {
      await sql.raw('drop table if exists things').execute(db);
      // One connection for the setting and the statements that need it.
      await db.connection().execute(async (own) => {
        const generatedColumns = async (name: string) =>
          Number(
            (
              await sql<{
                n: number | string;
              }>`select count(*) as n from information_schema.columns where table_schema = database() and table_name = ${name} and column_name = 'my_row_id'`.execute(
                own,
              )
            ).rows[0]!.n,
          );

        await sql.raw('set session sql_generate_invisible_primary_key = 1').execute(own);
        try {
          // MySQL 8.4 adds the invisible `my_row_id` to a table without a primary key of its own; MySQL 9 adds none to a table with a unique key on NOT NULL columns, because that key serves as
          // the primary key. A probe table without a unique key first proves that the setting reached this connection: the server generates a key for it on both versions.
          await sql.raw('create table generated_key_probe (a int not null)').execute(own);
          if ((await generatedColumns('generated_key_probe')) !== 1)
            throw new Error(
              'the setting sql_generate_invisible_primary_key did not reach this connection: a table without a unique key got no generated key',
            );
          await sql.raw('drop table generated_key_probe').execute(own);
          await sql.raw(`create table things (${COLUMNS}, unique key (name, n))`).execute(own);
        } finally {
          await sql.raw('set session sql_generate_invisible_primary_key = 0').execute(own);
        }

        if ((await generatedColumns('things')) !== 1) {
          // Only on MySQL 9 and newer is the column declared by hand, in the form the server writes it; on 8.4 a table without the generated key fails the test.
          const version = (await sql<{ v: string }>`select version() as v`.execute(own)).rows[0]!.v;

          if (version.startsWith('8.'))
            throw new Error(`things has no generated key on MySQL ${version}, which generates one for it`);
          await sql.raw('drop table things').execute(own);
          await sql
            .raw(
              `create table things (my_row_id bigint unsigned not null auto_increment invisible primary key, ${COLUMNS}, unique key (name, n))`,
            )
            .execute(own);
        }

        for (const statement of statements) await sql.raw(statement).execute(own);
      });

      return requireMysqlTables(db, [shape], FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      );
    };
    const refusedAs = (message: string | undefined) => {
      expect(message).toMatch(/^\[marmeon:D6\] The table things /);

      return message!;
    };

    it('accepts the generated column and its primary key, and accepts a table that has neither', async () => {
      expect(await generated([])).toBeUndefined();
      expect(await judged([`create table things (${COLUMNS}, unique key (name, n))`], KEYED)).toBeUndefined();
    });

    it('refuses the generated key when the shape does not allow it', async () => {
      expect(refusedAs(await generated([], UNKEYED))).toContain('my_row_id');
    });

    it.each([
      [
        'a visible my_row_id',
        `create table things (my_row_id bigint unsigned not null auto_increment primary key, ${COLUMNS}, unique key (name, n))`,
      ],
      [
        'my_row_id of another type',
        `create table things (my_row_id int unsigned not null auto_increment invisible primary key, ${COLUMNS}, unique key (name, n))`,
      ],
      [
        'a signed my_row_id',
        `create table things (my_row_id bigint not null auto_increment invisible primary key, ${COLUMNS}, unique key (name, n))`,
      ],
      [
        'a primary key on another column',
        `create table things (my_row_id bigint unsigned not null auto_increment invisible, ${COLUMNS}, primary key (n), unique key (my_row_id), unique key (name, n))`,
      ],
      [
        'a composite primary key',
        `create table things (my_row_id bigint unsigned not null auto_increment invisible, ${COLUMNS}, primary key (my_row_id, n), unique key (name, n))`,
      ],
    ])('refuses %s', async (_what, statement) => {
      expect(refusedAs(await judged([statement], KEYED))).toContain('the column my_row_id');
    });

    it('refuses an extra invisible column next to the generated key', async () => {
      expect(refusedAs(await generated(['alter table things add column other int null invisible']))).toContain('other');
    });
  });

  describe('requireMysqlTableKeys', () => {
    const NAME = 'name varchar(100) character set utf8mb4 collate utf8mb4_0900_bin not null';
    const OTHER: MysqlTableShape = { ...SHAPE, table: 'others' };
    const make = async (statements: string[]) => {
      await sql.raw('drop table if exists things').execute(db);
      await sql.raw('drop table if exists others').execute(db);
      for (const statement of statements) await sql.raw(statement).execute(db);
    };

    it('names PRIMARY for a primary key on id', async () => {
      await make([BASE]);

      expect(await requireMysqlTableKeys(db, [SHAPE], FEATURE)).toEqual(new Map([['things', 'PRIMARY']]));
    });

    it('names the unique index for a table without a primary key whose only unique index is on id', async () => {
      await make([
        `create table things (id bigint not null auto_increment, ${NAME}, unique key things_id_unique (id), index (name))`,
      ]);

      expect(await requireMysqlTableKeys(db, [SHAPE], FEATURE)).toEqual(new Map([['things', 'things_id_unique']]));
    });

    it('answers one entry for each table when several shapes are passed', async () => {
      await make([
        BASE,
        `create table others (id bigint not null auto_increment, ${NAME}, unique key others_id_unique (id), index (name))`,
      ]);

      expect(await requireMysqlTableKeys(db, [SHAPE, OTHER], FEATURE)).toEqual(
        new Map([
          ['things', 'PRIMARY'],
          ['others', 'others_id_unique'],
        ]),
      );
    });

    it('still refuses a table that differs', async () => {
      await make([
        `create table things (id bigint not null auto_increment, ${NAME}, unique key (id), unique key (name), index (name))`,
      ]);

      await expect(requireMysqlTableKeys(db, [SHAPE], FEATURE)).rejects.toThrow('has a further unique index');
      await sql.raw('drop table if exists others').execute(db);
      await expect(requireMysqlTableKeys(db, [SHAPE, OTHER], FEATURE)).rejects.toThrow(/further unique index|others is missing/);
    });
  });
});

describe.runIf(MYSQL_URL !== undefined)('requireMysqlStoreTables', () => {
  let drop: () => Promise<void>;
  let db: Kysely<any>;

  beforeAll(async () => {
    const fresh = await freshDatabase('mysql', { managed: false });

    drop = fresh.drop;
    db = new Kysely<any>({ dialect: createMysqlDialect({ url: (fresh.options as { url: string }).url, poolMax: 1 }) });
  });
  afterAll(async () => {
    await db.destroy();
    await drop();
  });

  const FEATURE = { what: 'the check store' };
  const MIGRATION = 'the migration of `marmeon make:check-table`';
  const TABLE = 'store_check_tokens';
  const OTHER = 'store_check_other';
  const PARENT = 'store_check_parent';
  const CHILD = 'store_check_child';
  const tokens: MysqlStoreTable = {
    table: TABLE,
    migration: MIGRATION,
    unique: [{ columns: ['token_hash'], why: 'a token is looked up by its hash' }],
  };
  const make = async (statements: string[]) => {
    await sql.raw(`drop table if exists ${CHILD}`).execute(db);
    await sql.raw(`drop table if exists ${TABLE}`).execute(db);
    for (const statement of statements) await sql.raw(statement).execute(db);
  };
  const create = (extra: string, engine = 'InnoDB') =>
    `create table ${TABLE} (id bigint not null auto_increment primary key, token_hash varchar(64) not null${extra === '' ? '' : `, ${extra}`}) engine = ${engine}`;
  const judged = (table: MysqlStoreTable = tokens) =>
    requireMysqlStoreTables(db, [table], FEATURE).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
  const indexRows = async () =>
    (
      await sql<{
        n: number | string;
      }>`select count(*) as n from information_schema.statistics where table_schema = database() and table_name = ${TABLE}`.execute(
        db,
      )
    ).rows[0]!.n;
  /** The table is judged, passes, and is not changed by it. */
  const passes = async (table: MysqlStoreTable = tokens) => {
    const before = Number(await indexRows());

    expect(await judged(table)).toBeUndefined();
    expect(Number(await indexRows())).toBe(before);
    expect(before).toBeGreaterThan(0);
  };

  it('refuses a missing table, and passes a missing table that is optional', async () => {
    await sql.raw(`drop table if exists ${TABLE}`).execute(db);

    expect(await judged()).toBe(
      `[marmeon:D6] The table ${TABLE} is missing, which the check store needs: run ${MIGRATION} (marmeon migrate).`,
    );
    expect(await judged({ ...tokens, optional: true })).toBeUndefined();
  });

  it('refuses a table that is not InnoDB, gives the statement, and passes once it runs', async () => {
    await make([create('unique (token_hash)', 'MyISAM')]);
    const message = (await judged())!;

    expect(message).toBe(
      `[marmeon:D6] The table ${TABLE} uses the engine "MyISAM", not InnoDB, and the check store on MySQL needs InnoDB's transactions and row locks. To make it so, run alter table ${TABLE} engine = InnoDB.`,
    );
    await sql.raw(`alter table ${TABLE} engine = InnoDB`).execute(db);
    await passes();
  });

  it('refuses a table without the unique index, gives the statement, and passes once it runs', async () => {
    await make([create('')]);
    const message = (await judged())!;
    const statement = /run (alter table .*?); it fails/.exec(message)![1]!;

    expect(message).toBe(
      `[marmeon:D6] The table ${TABLE} has no unique index on token_hash, and the check store on MySQL needs one: a token is looked up by its hash. To make it so, run alter table ${TABLE} add unique (\`token_hash\`); it fails while two rows share those values.`,
    );
    await sql.raw(statement).execute(db);
    await passes();
  });

  it('refuses a unique index on a prefix, a functional unique index and a plain index', async () => {
    await make([create('unique (token_hash(32))')]);
    expect(await judged()).toContain('has no unique index on token_hash');
    await make([create('unique ((lower(token_hash)))')]);
    expect(await judged()).toContain('has no unique index on token_hash');
    await make([create('index (token_hash)')]);
    expect(await judged()).toContain('has no unique index on token_hash');
  });

  it('passes the primary key on the key', async () => {
    await make([`create table ${TABLE} (token_hash varchar(64) not null primary key) engine = InnoDB`]);
    await passes();
  });

  it('passes a unique index on a subset of a two-column key, and refuses the table without it', async () => {
    const pair: MysqlStoreTable = { ...tokens, unique: [{ columns: ['a', 'b'], why: 'a pair is unique' }] };
    const pairTable = (extra: string) =>
      `create table ${TABLE} (id bigint not null auto_increment primary key, a varchar(20) not null, b varchar(20) not null${extra}) engine = InnoDB`;

    await make([pairTable(', unique (a)')]);
    await passes(pair);
    await make([pairTable('')]);
    expect(await judged(pair)).toBe(
      `[marmeon:D6] The table ${TABLE} has no unique index on a, b, and the check store on MySQL needs one: a pair is unique. To make it so, run alter table ${TABLE} add unique (\`a\`, \`b\`); it fails while two rows share those values.`,
    );
  });

  it('refuses a unique index that is wider than the key', async () => {
    await make([create('unique (id, token_hash)')]);
    expect(await judged()).toContain('has no unique index on token_hash');
  });

  it('passes an invisible unique index', async () => {
    await make([create('unique (token_hash) invisible')]);
    await passes();
  });

  it('passes a column written in another case than the key', async () => {
    await make([
      `create table ${TABLE} (id bigint not null auto_increment primary key, Token_Hash varchar(64) not null, unique (Token_Hash)) engine = InnoDB`,
    ]);
    await passes();
  });

  it('refuses a key column that the table does not have', async () => {
    await make([create('unique (token_hash)')]);

    expect(await judged({ ...tokens, unique: [{ columns: ['nonce'], why: 'x' }] })).toBe(
      `[marmeon:D6] The table ${TABLE} has no column nonce, which the check store needs on MySQL for a unique key: run ${MIGRATION} (marmeon migrate).`,
    );
  });

  it('judges nothing else: a foreign key, one pointing at the table, and a trigger pass', async () => {
    await make([create('unique (token_hash)')]);
    await sql.raw(`drop table if exists ${PARENT}`).execute(db);
    await sql.raw(`create table ${PARENT} (id bigint not null primary key) engine = InnoDB`).execute(db);
    await sql
      .raw(`alter table ${TABLE} add column parent_id bigint null, add foreign key (parent_id) references ${PARENT} (id)`)
      .execute(db);
    await sql
      .raw(
        `create table ${CHILD} (id bigint not null primary key, token_id bigint not null, foreign key (token_id) references ${TABLE} (id)) engine = InnoDB`,
      )
      .execute(db);
    await sql
      .raw(`create trigger ${TABLE}_trigger before insert on ${TABLE} for each row set new.token_hash = new.token_hash`)
      .execute(db);
    await passes();
    await sql.raw(`drop trigger ${TABLE}_trigger`).execute(db);
  });

  it('judges an optional table that exists', async () => {
    const optional: MysqlStoreTable = { ...tokens, optional: true };

    await make([create('unique (token_hash)', 'MyISAM')]);
    expect(await judged(optional)).toBe(
      `[marmeon:D6] The table ${TABLE} uses the engine "MyISAM", not InnoDB, and the check store on MySQL needs InnoDB's transactions and row locks. To make it so, run alter table ${TABLE} engine = InnoDB.`,
    );
    await make([create('')]);
    expect(await judged(optional)).toContain(`The table ${TABLE} has no unique index on token_hash`);
  });

  it('judges each table of a call against its own rows, in either order', async () => {
    const other: MysqlStoreTable = { ...tokens, table: OTHER };
    const both = (tables: MysqlStoreTable[]) =>
      requireMysqlStoreTables(db, tables, FEATURE).then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      );

    await sql.raw(`drop table if exists ${OTHER}`).execute(db);
    await sql.raw(create('unique (token_hash)').replace(TABLE, OTHER)).execute(db);
    await make([create('')]);

    expect(await both([other, tokens])).toContain(`The table ${TABLE} has no unique index on token_hash`);
    expect(await both([tokens, other])).toContain(`The table ${TABLE} has no unique index on token_hash`);
    expect(await both([other])).toBeUndefined();

    await sql.raw(`alter table ${OTHER} add column extra varchar(20) not null, add unique (extra)`).execute(db);
    const needsExtra: MysqlStoreTable = { ...tokens, unique: [{ columns: ['extra'], why: 'x' }] };

    expect(await both([needsExtra, other])).toBe(
      `[marmeon:D6] The table ${TABLE} has no column extra, which the check store needs on MySQL for a unique key: run ${MIGRATION} (marmeon migrate).`,
    );
  });
});
