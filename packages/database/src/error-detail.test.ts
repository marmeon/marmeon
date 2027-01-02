import { rmSync } from 'node:fs';
import { ConsoleLogger, Redactor, type Application, type ModuleDefinition } from '@marmeon/core';
import { describeError } from '@marmeon/core/internal';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';
import { freshConnections } from './__fixtures__/databases.ts';
import { Migrator, uniqueViolationColumns, type Connections } from './index.ts';
import { databaseOf } from './query/index.ts';

const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: fixtures('auth') },
  { name: 'accounts', migrations: fixtures('accounts') },
];
// No secret form: a password hash would be masked by its shape.
const MARKER = `row-marker-${crypto.randomUUID().slice(0, 8)}`;

interface Tables {
  accounts: { email: string; password: string };
}

interface Refused {
  readonly code?: string;
  readonly detail?: string;
  readonly where?: string;
  readonly internalQuery?: string;
}

const refusalOf = (statement: Promise<unknown>): Promise<Refused> =>
  statement.then(
    () => {
      throw new Error('the statement was not refused');
    },
    (error: unknown) => error as Refused,
  );

/** What a `ConsoleLogger` and a failed job's entry write of `error`. */
function written(error: unknown): string[] {
  const lines: string[] = [];
  const console_ = vi.spyOn(console, 'error').mockImplementation((...line: unknown[]) => void lines.push(line.join(' ')));

  onTestFinished(() => console_.mockRestore());
  new ConsoleLogger().error('Save failed', { error });
  console_.mockRestore();

  return [...lines, describeError(error, new Redactor())];
}

function expectMasked(error: Refused, field: 'detail' | 'where' | 'internalQuery', code: string): void {
  // Without the value on the raw error, its absence below would prove nothing.
  expect(error[field]).toContain(MARKER);
  const entries = written(error);

  expect(entries).toHaveLength(2);
  for (const entry of entries) {
    expect(entry).toContain(`"${field}":"[redacted]"`);
    expect(entry).toContain(`"code":"${code}"`);
    expect(entry).not.toContain(MARKER);
  }
}

describe.runIf(process.env.MARMEON_TEST_PGSQL_URL)('the row a Postgres error quotes — on pgsql', () => {
  let root: string;
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<Tables>;

  beforeAll(async () => {
    root = workspaceTempDir('marmeon-error-detail-');
    ({ connections, close } = await freshConnections('pgsql'));
    await new Migrator({ modules, root } as unknown as Application, connections).migrate();
    db = connections.get<Tables>();
    await sql`alter table accounts add constraint accounts_not_refused check (email <> 'refused@example.com')`.execute(db);
    await sql`create table error_detail_documents (document jsonb not null)`.execute(db);
  });
  afterAll(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });

  it('a failed check of a statement of Kysely and of the builder does not write the row', async () => {
    const row = { email: 'refused@example.com', password: MARKER };

    expectMasked(await refusalOf(db.insertInto('accounts').values(row).execute()), 'detail', '23514');
    expectMasked(await refusalOf(databaseOf<Tables>(connections).insertInto('accounts').values(row).run()), 'detail', '23514');
  });

  it('a refused NULL does not write the row', async () => {
    const statement = sql`insert into accounts (email, password) values (null, ${MARKER})`.execute(db);

    expectMasked(await refusalOf(statement), 'detail', '23502');
  });

  it('a JSON document Postgres refuses is not written from where', async () => {
    const document = JSON.stringify({ password: MARKER, bio: `x${String.fromCharCode(0)}` });
    const statement = sql`insert into error_detail_documents (document) values (${document}::jsonb)`.execute(db);

    expectMasked(await refusalOf(statement), 'where', '22P05');
  });

  it('the statement a database function built is not written from internalQuery', async () => {
    await sql`create table error_detail_built (secret text)`.execute(db);
    await sql`
      create function error_detail_build(value text) returns void language plpgsql as $$
      begin
        execute format('insert into error_detail_built (nocolumn, secret) values (1, %L)', value);
      end $$
    `.execute(db);
    const statement = sql`select error_detail_build(${MARKER})`.execute(db);

    expectMasked(await refusalOf(statement), 'internalQuery', '42703');
  });

  it('a duplicate still names its column after it was logged', async () => {
    const row = { email: `${MARKER}@example.com`, password: 'first' };

    await db.insertInto('accounts').values(row).execute();
    const error = await refusalOf(db.insertInto('accounts').values(row).execute());

    expectMasked(error, 'detail', '23505');
    expect(uniqueViolationColumns(error)).toEqual(['email']);
  });
});
