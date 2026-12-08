import { readFileSync } from 'node:fs';
import { createApplication, env } from '@marmeon/core';
import { Output } from 'marmeon';
import {
  CompiledQuery,
  Kysely,
  PostgresAdapter,
  PostgresQueryCompiler,
  sql,
  type DatabaseIntrospector,
  type Driver,
  type QueryResult,
  type TableMetadata,
} from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migratorConnection, registerInspection } from './migrator-connection.ts';
import { DbShowCommand } from './commands/db-show.ts';
import { Connections, DatabaseServiceProvider, defineConnection } from './index.ts';
import { drivers, freshConnections } from './__fixtures__/databases.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`./__fixtures__/formats/cli-db-show/${name}.json`, import.meta.url), 'utf8'));
}

/** A Postgres-shaped connection that needs no server: a version, two tables in `public`, 7 rows each. */
function fakePostgres(): Kysely<any> {
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => ({
      executeQuery: async (query: CompiledQuery): Promise<QueryResult<any>> => ({
        rows: query.sql.includes('version()') ? [{ v: 'PostgreSQL 16.2 on x86_64-pc-linux-gnu' }] : [{ count: '7' }],
      }),
      streamQuery: async function* () {},
    }),
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  const column = (name: string) => ({
    name,
    dataType: 'text',
    isNullable: true,
    isAutoIncrementing: false,
    hasDefaultValue: false,
  });
  const tables: TableMetadata[] = [
    {
      name: 'users',
      schema: 'public',
      isView: false,
      isForeign: false,
      columns: [column('id'), column('name'), column('email')],
    },
    { name: 'posts', schema: 'public', isView: false, isForeign: false, columns: [column('id'), column('title')] },
  ];
  const introspector: DatabaseIntrospector = {
    getSchemas: async () => [],
    getTables: async () => tables,
  };

  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: () => introspector,
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

const Reporting = defineConnection('reporting', {
  env: env({ REPORTING_PASSWORD: env.string() }),
  resolve: (e) => ({
    driver: 'pgsql',
    host: 'reports.internal',
    database: 'reports',
    username: 'analyst',
    password: e.REPORTING_PASSWORD,
  }),
});

async function show(vars: Record<string, string>, options: Record<string, string | boolean> = {}) {
  const app = await createApplication(
    { root: tempDir('marmeon-db-show-'), discover: false, config: [Reporting], providers: [DatabaseServiceProvider] },
    { env: { REPORTING_PASSWORD: 'unused', ...vars } },
  );
  const connections = app.container.make(Connections);
  const db = fakePostgres();
  const stdout: string[] = [];
  const stderr: string[] = [];

  vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => (stderr.push(String(text)), true));
  const fake = { options: (name?: string) => connections.options(name), get: () => db } as unknown as Connections;

  for (const name of ['default', 'reporting']) registerInspection(fake, name, db);
  const command = new DbShowCommand(fake);
  const code = await command.handle({ args: [], options, output: new Output(), root: '/' } as never);

  vi.restoreAllMocks();
  await app.shutdown();

  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const POSTGRES = { DB_DRIVER: 'pgsql' };

describe('db:show --json', () => {
  it('prints one document for a SQLite database, matching the stored format', async () => {
    const app = await createApplication(
      { root: tempDir('marmeon-db-show-'), discover: false, providers: [DatabaseServiceProvider] },
      { env: { DB_DATABASE: ':memory:', DB_MANAGED: 'false' } },
    );
    const connections = app.container.make(Connections);

    await sql`create table notes (id integer primary key, body text)`.execute(connections.get());
    await sql`insert into notes (body) values ('a'), ('b')`.execute(connections.get());
    const stdout: string[] = [];

    vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
    const code = await new DbShowCommand(connections).handle({
      args: [],
      options: { json: true },
      output: new Output(),
      root: '/',
    } as never);

    vi.restoreAllMocks();
    await app.shutdown();

    expect(code).toBe(0);
    const out = stdout.join('');

    expect(out.endsWith('\n')).toBe(true);
    const document = JSON.parse(out) as Record<string, unknown>;

    expect(Object.keys(document)).toEqual(['format', 'connection', 'driver', 'target', 'server', 'tables', 'warnings']);
    expect(document.server).toMatch(/^SQLite \d+\.\d+\.\d+/);
    const expected = fixture('v1');

    expect({ ...document, server: expected.server }).toMatchObject(expected);
    expect((document.tables as object[]).map((table) => Object.keys(table))).toEqual([['name', 'schema', 'columns', 'rows']]);
  });

  it('prints a Postgres database with the schema of each table, matching the stored format', async () => {
    const { code, stdout, stderr } = await show(
      { ...POSTGRES, DB_URL: 'postgres://app:geheim@db.internal:5433/shop?sslmode=require' },
      { json: true },
    );

    expect(code).toBe(0);
    expect(stderr).toBe('');
    const document = JSON.parse(stdout) as Record<string, unknown>;

    expect(document).toMatchObject(fixture('v1-pgsql'));
    expect((document.tables as object[]).map((table) => Object.keys(table))).toEqual(
      Array(2).fill(['name', 'schema', 'columns', 'rows']),
    );
  });

  it('prints an empty database as an empty list', async () => {
    const app = await createApplication(
      { root: tempDir('marmeon-db-show-'), discover: false, providers: [DatabaseServiceProvider] },
      { env: { DB_DATABASE: ':memory:' } },
    );
    const stdout: string[] = [];

    vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
    await new DbShowCommand(app.container.make(Connections)).handle({
      args: [],
      options: { json: true },
      output: new Output(),
      root: '/',
    } as never);
    vi.restoreAllMocks();
    await app.shutdown();
    expect(JSON.parse(stdout.join('')).tables).toEqual([]);
  });

  it('prints the text without --json, with the driver in front of the target', async () => {
    const { stdout } = await show({ ...POSTGRES, DB_URL: 'postgres://app:geheim@db.internal/shop' });

    expect(stdout).toContain('Target      pgsql postgres://app:***@db.internal/shop');
    expect(stdout).toContain('public.users');
  });
});

// The document lands in CI logs and agent transcripts: nothing of a connection's secrets may reach stdout or stderr, in
// text or JSON, whichever way the password was configured.
describe('db:show never prints a secret of the connection', () => {
  const secrets = [
    'geheim',
    'geheim2',
    'geheim3',
    'p@ss/word',
    'p%40ss%2Fword',
    'sslkey',
    '/x',
    'keys',
    'sslpassword',
    'sslcert',
    'options',
  ];

  const cases: Record<string, { vars: Record<string, string>; options?: Record<string, string> }> = {
    'user:password@ and a password and a key path in the query': {
      vars: { DB_URL: 'postgres://u:geheim@h/db?sslkey=/x&password=geheim2' },
    },
    'a percent-encoded password': { vars: { DB_URL: 'postgres://u:p%40ss%2Fword@h/db' } },
    'a password with no user name': { vars: { DB_URL: 'postgresql://:geheim@h/db' } },
    'the password parameter in other case, and a fragment': {
      vars: { DB_URL: 'postgres://u@h/db?PassWord=geheim2&SSLKey=/x#geheim3' },
    },
    'ssl parameters of every kind': {
      vars: {
        DB_URL:
          'postgres://u:geheim@h/db?sslmode=require&sslrootcert=/keys/ca.pem&sslcert=/keys/c.pem&sslpassword=geheim2&options=-c%20x',
      },
    },
    'DB_PASSWORD in parts': { vars: { DB_HOST: 'h', DB_USERNAME: 'u', DB_PASSWORD: 'p@ss/word', DB_DATABASE: 'db' } },
    'a password option of another connection': {
      vars: { DB_DATABASE: 'app', REPORTING_PASSWORD: 'geheim' },
      options: { database: 'reporting' },
    },
  };

  for (const [name, { vars, options }] of Object.entries(cases)) {
    for (const json of [true, false]) {
      it(`${name} (${json ? 'json' : 'text'})`, async () => {
        const { code, stdout, stderr } = await show({ ...POSTGRES, ...vars }, { ...options, ...(json ? { json: true } : {}) });

        expect(code).toBe(0);
        for (const secret of secrets) {
          expect(stdout, secret).not.toContain(secret);
          expect(stderr, secret).not.toContain(secret);
        }

        if (json) expect(JSON.parse(stdout).target).toMatch(/^postgres(ql)?:\/\//);
      });
    }
  }

  it('a SQLite database prints its file and nothing else', async () => {
    const app = await createApplication(
      { root: tempDir('marmeon-db-show-'), discover: false, providers: [DatabaseServiceProvider] },
      { env: { DB_DATABASE: ':memory:' } },
    );
    const stdout: string[] = [];

    vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
    await new DbShowCommand(app.container.make(Connections)).handle({
      args: [],
      options: { json: true },
      output: new Output(),
      root: '/',
    } as never);
    vi.restoreAllMocks();
    await app.shutdown();
    expect(JSON.parse(stdout.join('')).target).toBe(':memory:');
  });
});

// Also runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.
describe.each(drivers)('db:show with names that hold a dot and control characters on %s', (driver) => {
  async function showOf(connections: Connections, options: Record<string, string | boolean>) {
    const stdout: string[] = [];

    vi.spyOn(process.stdout, 'write').mockImplementation((text) => (stdout.push(String(text)), true));
    try {
      await new DbShowCommand(connections).handle({ args: [], options, output: new Output(), root: '/' } as never);
    } finally {
      vi.restoreAllMocks();
    }

    return stdout.join('');
  }

  it('counts a table whose name holds a dot and writes its control characters out', async () => {
    vi.stubEnv('FORCE_COLOR', '0');
    const { connections, close } = await freshConnections(driver, { record: false });
    const name = 'x.\x1b]8;;evil\x07y';
    const db = migratorConnection(connections);

    await sql`create table ${sql.id(name)} (id integer)`.execute(db);
    try {
      await sql`insert into ${sql.id(name)} (id) values (1), (2)`.execute(db);
      const out = await showOf(connections, {});
      const line = out.split('\n').find((l) => l.includes('evil'))!;

      expect(line).toContain('x.\\u001b]8;;evil\\u0007y');
      expect(line.trim().endsWith('2')).toBe(true);
      expect(out).not.toMatch(/[^\P{Cc}\n]/u);
    } finally {
      await sql`drop table if exists ${sql.id(name)}`.execute(db);
      await close();
    }
  });

  it.skipIf(driver !== 'pgsql')('counts a table in another schema under its own schema', async () => {
    const { connections, close } = await freshConnections(driver, { record: false });
    const db = migratorConnection(connections);

    await sql`create schema db_show_other`.execute(db);
    try {
      await sql`create table public.db_show_t (id integer)`.execute(db);
      await sql`create table db_show_other.db_show_t (id integer)`.execute(db);
      await sql`insert into db_show_other.db_show_t (id) values (1), (2), (3)`.execute(db);
      const document = JSON.parse(await showOf(connections, { json: true })) as {
        tables: { name: string; schema: string; rows: number }[];
      };
      const counted = document.tables.filter((t) => t.name === 'db_show_t').map((t) => [t.schema, t.rows]);

      expect(counted.toSorted()).toEqual([
        ['db_show_other', 3],
        ['public', 0],
      ]);
    } finally {
      await sql`drop table if exists public.db_show_t`.execute(db);
      await sql`drop schema if exists db_show_other cascade`.execute(db);
      await close();
    }
  });
});
