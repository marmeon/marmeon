import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Application, ModuleDefinition } from '@marmeon/core';
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import { Migrator, type Connections } from './index.ts';
import { mayBeMigratorTable } from './migration-state.ts';
import type { SchemaMetadata } from './metadata.ts';
import { hasNonAscii, isUnknownNonAscii, refusalFold } from './mysql-names.ts';
import { guardSecrets } from './secret-guard.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// MySQL folds the names of columns with Unicode rules (a Kelvin sign is a `k`, `İ` is an `i`, `Ü` is a `ü`). The guard for secret columns
// does not imitate them: an ASCII name is compared without case, and a name with any other character must be exactly a column of its
// source. The cases run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL; the unit cases need no server.

const KELVIN = String.fromCodePoint(0x212a);
const DOTTED_I = String.fromCodePoint(0x130);
const U_UMLAUT_CAPITAL = String.fromCodePoint(0xdc);
const U_UMLAUT = String.fromCodePoint(0xfc);
const PIN = `${U_UMLAUT}ser_pin`;
const EXACT = `${U_UMLAUT_CAPITAL}n${String.fromCodePoint(0xef)}`;

describe('the names MySQL may read as another spelling', () => {
  it('tells a name with a character outside ASCII from one without', () => {
    expect(hasNonAscii('token_hash')).toBe(false);
    expect(hasNonAscii(`to${KELVIN}en_hash`)).toBe(true);
    expect(isUnknownNonAscii(`to${KELVIN}en_hash`, new Set(['token_hash']))).toBe(true);
    expect(isUnknownNonAscii(`to${KELVIN}en_hash`, new Set([`to${KELVIN}en_hash`]))).toBe(false);
    expect(isUnknownNonAscii('TOKEN_HASH', new Set(['token_hash']))).toBe(false);
  });

  it('folds a name further than MySQL does, for the checks that only refuse', () => {
    expect(refusalFold(`TO${KELVIN}EN`)).toBe('token');
    expect(refusalFold(`MIGRAT${DOTTED_I}ONS`)).toBe('migrations');
    expect(refusalFold(`${DOTTED_I}d`)).toBe('id');
    expect(refusalFold(`${U_UMLAUT_CAPITAL}ser`)).toBe(`${U_UMLAUT}ser`);
    expect(refusalFold('Users_2')).toBe('users_2');
  });

  it('refuses a name that may be a table of the migrator on MySQL whatever the spelling, and leaves the other drivers as they were', () => {
    for (const name of ['migrations', 'MIGRATIONS', `MIGRAT${DOTTED_I}ONS`, 'MIGRATION_LOCK', `MIGRAT${DOTTED_I}ON_LOCK`]) {
      expect(mayBeMigratorTable(name, 'mysql'), name).toBe(true);
    }

    expect(mayBeMigratorTable(`MIGRAT${DOTTED_I}ONS`, 'pgsql')).toBe(false);
    expect(mayBeMigratorTable(`MIGRAT${DOTTED_I}ONS`, 'sqlite')).toBe(false);
    expect(mayBeMigratorTable('MIGRATIONS', 'pgsql')).toBe(true);
  });
});

describe('a table named under another spelling on MySQL', () => {
  // The guard only: a server with lower_case_table_names 1 or 2 would read the Kelvin name as `keys`; CI runs the server with 0.
  const metadata = (driver: 'mysql' | 'pgsql'): SchemaMetadata =>
    ({
      driver,
      managed: true,
      kinds: new Map([
        [
          'keys',
          new Map([
            ['id', 'integer'],
            ['token', 'string'],
          ]),
        ],
      ]),
      secrets: new Map([['keys', new Set(['token'])]]),
    }) as unknown as SchemaMetadata;
  const planner = new Kysely<any>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new MysqlIntrospector(db),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
  });
  const read = (table: string) =>
    planner
      .selectFrom(table as never)
      .select('id' as never)
      .toOperationNode();

  it('refuses a name outside ASCII that is no table exactly but folds to one, before the select list is read', () => {
    expect(() => guardSecrets(read(`${KELVIN}eys`), metadata('mysql'))).toThrow(
      /^\[marmeon:D9\] This query reads the table ".*", which MySQL may read as the table "keys"/,
    );
    expect(() =>
      guardSecrets(
        planner
          .selectFrom(`${KELVIN}eys` as never)
          .select('token' as never)
          .toOperationNode(),
        metadata('mysql'),
      ),
    ).toThrow(/^\[marmeon:D9\] This query reads the table/);
  });

  it('leaves a table of the schema by its name, another table, and any name on another driver', () => {
    expect(() => guardSecrets(read('keys'), metadata('mysql'))).not.toThrow();
    expect(() => guardSecrets(read(`${KELVIN}rate`), metadata('mysql'))).not.toThrow();
    expect(() => guardSecrets(read(`${KELVIN}eys`), metadata('pgsql'))).not.toThrow();
  });
});

describe.runIf(MYSQL_URL !== undefined)('secret columns, read under another spelling on MySQL', () => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let root: string;

  beforeAll(async () => {
    root = workspaceTempDir('marmeon-secret-names-');
    const index = JSON.stringify(new URL('./index.ts', import.meta.url).href);

    // The names the shipped stores use, a column named with a letter outside ASCII, and a second table.
    writeFileSync(
      join(root, '2026_01_01_000000_create_strongbox_table.ts'),
      `import { defineMigration } from ${index};
export default defineMigration({
  up: (schema) => {
    schema.create('owners', (table) => {
      table.id();
      table.string('name');
    });
    schema.create('strongbox', (table) => {
      table.id();
      table.integer('owner_id');
      table.string('label');
      table.string('${EXACT}');
      table.string('token_hash').secret();
      table.string('remember_validator_hash').secret();
      table.string('${PIN}').secret();
    });
  },
  down: (schema) => {
    schema.drop('strongbox');
    schema.drop('owners');
  },
});
`,
    );
    ({ connections, close } = await freshConnections('mysql'));
    const module: ModuleDefinition = { name: 'strongboxs', migrations: new URL(`file://${root}/`) };

    await new Migrator({ modules: [module], root } as unknown as Application, connections).migrate();
    db = connections.get<any>();
    const [owner] = await db.insertInto('owners').values({ name: 'Ada' }).execute();

    await db
      .insertInto('strongbox')
      .values({
        owner_id: Number(owner!.insertId),
        label: 'one',
        [EXACT]: 'plain',
        token_hash: 'hash-1',
        remember_validator_hash: 'hash-2',
        [PIN]: 'hash-3',
      })
      .execute();
  });
  afterAll(async () => {
    await close?.();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const refused = async (run: () => { execute(): Promise<unknown> }) => {
    const error = await (async () => run().execute())().then(
      () => undefined,
      (caught: Error) => caught,
    );

    expect(error?.message).toMatch(/^\[marmeon:D9\] /);
    expect(error!.message).not.toContain('hash-');
  };
  const spellings = [
    ['token_hash', `to${KELVIN}en_hash`],
    ['remember_validator_hash', `remember_val${DOTTED_I}dator_hash`],
    [PIN, `${U_UMLAUT_CAPITAL}ser_pin`],
  ] as const;

  it.each(spellings)('refuses a select of %s written as another spelling', async (_name, other) => {
    await refused(() => db.selectFrom('strongbox').select(['label', other]));
    await refused(() => db.selectFrom('strongbox').select(other));
  });

  it.each(spellings)('refuses %s under a selection alias, qualified, and through a table alias', async (_name, other) => {
    await refused(() => db.selectFrom('strongbox').select(`${other} as t`));
    await refused(() => db.selectFrom('strongbox').select(`strongbox.${other}`));
    await refused(() => db.selectFrom('strongbox as v').select(`v.${other}`));
    await refused(() =>
      db.selectFrom('owners').innerJoin('strongbox', 'strongbox.owner_id', 'owners.id').select(['owners.name', other]),
    );
  });

  it('refuses a qualifier that may be the source under another spelling', async () => {
    await refused(() => db.selectFrom(`strongbox as ${KELVIN}`).select('k.token_hash'));
    await refused(() => db.selectFrom(`strongbox as ${U_UMLAUT_CAPITAL}`).select(`${U_UMLAUT}.token_hash`));
  });

  it.each(spellings)('refuses %s in the select of a relation', async (_name, other) => {
    const owners = (callback: (q: any) => any) =>
      db
        .selectFrom('owners')
        .select('name')
        .withRelation('strongboxs', { table: 'strongbox', foreignKey: 'owner_id', localKey: 'id' }, callback as never);

    await refused(() => owners((q) => q.select(['strongbox.label', `strongbox.${other}`])));
    // Unqualified, the relation already refuses a name that is no column of its table.
    const error = await (async () => owners((q) => q.select(other)).execute())().then(
      () => undefined,
      (caught: Error) => caught,
    );

    expect(error?.message).toMatch(/^withRelation\('strongboxs'\): ".*" is not a column of strongbox/);
  });

  // A derived table has no columns the guard knows: an unqualified name outside ASCII beside a table with secret columns is refused
  // (D9) unless that table has it exactly, whichever source it comes from. Qualified by the derived table's alias, it is read.
  it('refuses an unqualified name outside ASCII that only a derived table has, joined with a table with secret columns, and reads it qualified', async () => {
    const other = `${String.fromCodePoint(0xc4)}rger`;
    const joined = () =>
      db.selectFrom('strongbox').innerJoin(
        db
          .selectFrom('owners')
          .select(['id', sql<string>`'x'`.as(other)])
          .as('d'),
        'd.id',
        'strongbox.owner_id',
      );

    await refused(() => joined().select(['label', other]));
    expect(
      await joined()
        .select(['strongbox.label', `d.${other}`])
        .execute(),
    ).toEqual([{ label: 'one', [other]: 'x' }]);
  });

  it('still reads a column named exactly, and a name outside ASCII on a table without secret columns', async () => {
    expect(await db.selectFrom('strongbox').select(['label', EXACT]).execute()).toEqual([{ label: 'one', [EXACT]: 'plain' }]);
    // The table of owners holds no secret column: the check leaves the name to the database, whose own error it is.
    const error = await (async () =>
      db
        .selectFrom('owners')
        .select(`n${String.fromCodePoint(0xe4)}me`)
        .execute())().then(
      () => undefined,
      (caught: Error) => caught,
    );

    expect(error?.message).toMatch(/Unknown column/);
  });

  it('still refuses the ASCII spellings by case, as before', async () => {
    await refused(() => db.selectFrom('strongbox').select('TOKEN_HASH'));
    await refused(() => db.selectFrom('strongbox').select(PIN));
    await refused(() => db.selectFrom('strongbox').select('Strongbox.Token_Hash'));
  });
});
