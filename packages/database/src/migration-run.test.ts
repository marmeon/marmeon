import type { Application, ModuleDefinition } from '@marmeon/core';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { drivers, freshDatabase, silent } from './__fixtures__/databases.ts';
import { Connections, MigrationStateError, Migrator } from './index.ts';
import { inspectionConnection, migratorConnection } from './migrator-connection.ts';

// Pins the order of one migration run, up and down: what the schema, the record, the marker and the published schema look like after
// a failure and after the resume. Also runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.

const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const auth: ModuleDefinition = { name: 'auth', migrations: fixtures('auth') };
const parcels: ModuleDefinition = { name: 'run-elsewhere-down', migrations: fixtures('run-elsewhere-down') };
const tally: ModuleDefinition = { name: 'run-elsewhere-rows', migrations: fixtures('run-elsewhere-rows') };
const broken: ModuleDefinition = { name: 'broken', migrations: fixtures('broken') };
const badDown: ModuleDefinition = { name: 'bad-down', migrations: fixtures('bad-down') };

const USERS = '2026_01_01_000000_create_users_table';
const PARCELS = '2026_05_20_000000_create_parcels_table';
const TALLY = '2026_05_21_000000_create_tally_table';
const MULTIPLY = '2026_05_22_000000_multiply_the_tally';

/** Makes the step of a fixture that names `step` throw; the hook is gone when the test ends. */
const failing = (step: string | undefined) => {
  const holder = globalThis as { failMigrationStep?: string };

  if (step === undefined) delete holder.failMigrationStep;
  else {
    holder.failMigrationStep = step;
    onTestFinished(() => void delete holder.failMigrationStep);
  }
};
const failure = (work: () => Promise<unknown>) =>
  work().then(
    () => undefined,
    (error: unknown) => error,
  );

describe.each(drivers)('one migration run on %s', (driver) => {
  let connections: Connections;
  let built = false;
  let drops: (() => Promise<void>)[] = [];
  let published: string[][] = [];

  beforeEach(async () => {
    built = false;
    drops = [];
    const main = await freshDatabase(driver);

    drops.push(main.drop);
    const other = await freshDatabase(driver);

    drops.push(other.drop);
    connections = new Connections({ connections: { default: main.options, system: other.options }, root: '/', logger: silent });
    // Every schema the run hands the connections, by the names of its tables.
    published = [];
    const publish = connections.publish.bind(connections);

    vi.spyOn(connections, 'publish').mockImplementation((projection) => {
      published.push([...projection.tables.keys()]);
      publish(projection);
    });
    built = true;
  }, 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    if (built) await connections.destroy();
    for (const drop of drops) await drop();
  }, 60_000);

  const migrator = (...modules: ModuleDefinition[]) =>
    new Migrator({ modules, root: '/' } as unknown as Application, connections);
  const tablesOf = async (name: string) =>
    (await inspectionConnection(connections, name).introspection.getTables()).map((table) => table.name).sort();
  const recorded = async () =>
    (await migratorConnection(connections).selectFrom('migrations').select(['name', 'batch']).orderBy('id').execute()).map(
      (row) => row.name,
    );
  const markers = () => migratorConnection(connections).selectFrom('migration_interruption').selectAll().execute();
  const tallies = async () =>
    (await sql<{ n: number }>`select n from tally`.execute(inspectionConnection(connections, 'system'))).rows.map((row) =>
      Number(row.n),
    );
  const everPublished = (table: string) => published.some((names) => names.includes(table));

  /** Refuses every insert into the record of migrations, through the migrator's connection. */
  async function refuseRecord() {
    const books = migratorConnection(connections);

    if (driver === 'sqlite')
      await sql`create trigger refuse_record before insert on migrations begin select raise(abort, 'record refused'); end`.execute(
        books,
      );
    else if (driver === 'pgsql') {
      await sql`create function refuse_record() returns trigger language plpgsql as $$ begin raise exception 'record refused'; end $$`.execute(
        books,
      );
      await sql`create trigger refuse_record before insert on migrations for each row execute function refuse_record()`.execute(
        books,
      );
    } else
      await sql`create trigger refuse_record before insert on migrations for each row signal sqlstate '45000' set message_text = 'record refused'`.execute(
        books,
      );
  }

  const allowRecord = async () =>
    void (await sql
      .raw(driver === 'pgsql' ? 'drop trigger refuse_record on migrations' : 'drop trigger refuse_record')
      .execute(migratorConnection(connections)));

  /** An up() on another connection whose record is refused after the commit there: what `onInterrupted` was told. */
  async function recordRefused() {
    await migrator(auth).migrate();
    await refuseRecord();
    const left: unknown[] = [];

    published = [];
    await expect(migrator(auth, parcels).migrate({ onInterrupted: (found) => left.push(found) })).rejects.toThrow(
      /record refused/,
    );
    expect(await tablesOf('system')).toContain('parcels');
    expect(await recorded()).toEqual([USERS]);
    expect(published.length).toBeGreaterThan(0);
    expect(everPublished('parcels')).toBe(false);
    await allowRecord();

    return left;
  }

  it.runIf(driver !== 'mysql')(
    'leaves the table on another connection without its record when the record is refused after the commit there, and the next run refuses it with D3',
    async () => {
      expect(await recordRefused()).toEqual([]);
      const error = await failure(() => migrator(auth, parcels).migrate());

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/^\[marmeon:D3\]/);
      expect((error as Error).message).toContain('parcels');
    },
    60_000,
  );

  it.runIf(driver === 'mysql')(
    'leaves the table on another connection without its record when the record is refused after the commit there, and marks it, which `done` records',
    async () => {
      expect(await recordRefused()).toEqual([
        { name: PARCELS, module: 'run-elsewhere-down', connection: 'system', direction: 'up' },
      ]);
      const [marker] = await markers();

      expect(marker).toMatchObject({ name: PARCELS, connection_name: 'system', direction: 'up' });
      expect(await migrator(auth, parcels).resolveInterruption('done')).toMatchObject({ name: PARCELS });
      expect(await markers()).toEqual([]);
      expect(
        await migratorConnection(connections).selectFrom('migrations').select(['name', 'batch']).orderBy('id').execute(),
      ).toEqual([
        { name: USERS, batch: 1 },
        { name: PARCELS, batch: marker!.batch },
      ]);
    },
    60_000,
  );

  it.runIf(driver !== 'mysql')(
    'keeps the table, the record and the published schema of a down() on another connection that fails after its first statement, and rolls it back on the next run',
    async () => {
      await migrator(auth).migrate();
      await migrator(auth, parcels).migrate();
      failing('down');
      published = [];
      await expect(migrator(auth, parcels).rollback()).rejects.toThrow(/step refused/);
      expect(await tablesOf('system')).toContain('parcels');
      expect(await recorded()).toEqual([USERS, PARCELS]);
      expect(published.length).toBeGreaterThan(0);
      expect(published.every((names) => names.includes('parcels'))).toBe(true);
      failing(undefined);
      expect((await migrator(auth, parcels).rollback()).map((run) => run.name)).toEqual([PARCELS]);
      expect(await tablesOf('system')).not.toContain('parcels');
      expect(await recorded()).toEqual([USERS]);
    },
    60_000,
  );

  it.runIf(driver === 'mysql')(
    'commits the drop of a down() on another connection, keeps its record and a marker, and refuses a second rollback until the marker is resolved',
    async () => {
      await migrator(auth).migrate();
      await migrator(auth, parcels).migrate();
      failing('down');
      const left: unknown[] = [];

      await expect(migrator(auth, parcels).rollback({ onInterrupted: (found) => left.push(found) })).rejects.toThrow(
        /step refused/,
      );
      expect(await tablesOf('system')).not.toContain('parcels');
      expect(await recorded()).toEqual([USERS, PARCELS]);
      expect(await markers()).toEqual([expect.objectContaining({ name: PARCELS, connection_name: 'system', direction: 'down' })]);
      expect(left).toEqual([{ name: PARCELS, module: 'run-elsewhere-down', connection: 'system', direction: 'down' }]);
      failing(undefined);
      const second = await failure(() => migrator(auth, parcels).rollback());

      expect(second).toBeInstanceOf(MigrationStateError);
      expect(second).toMatchObject({ reason: 'interrupted' });
      expect(await recorded()).toEqual([USERS, PARCELS]);
      expect(await markers()).toHaveLength(1);
      expect(await migrator(auth, parcels).resolveInterruption('done')).toMatchObject({ name: PARCELS });
      expect(await recorded()).toEqual([USERS]);
      expect(await markers()).toEqual([]);
      await migrator(auth, parcels).migrate();
      expect(await tablesOf('system')).toContain('parcels');
    },
    60_000,
  );

  it.runIf(driver !== 'mysql')(
    'rolls rows alone on another connection back whole when a later step fails, and runs them again on the next run',
    async () => {
      failing('rows');
      await expect(migrator(auth, tally).migrate()).rejects.toThrow(/step refused/);
      expect(await recorded()).toEqual([USERS, TALLY]);
      expect(await tallies()).toEqual([1]);
      expect(await tablesOf('default')).not.toContain('migration_interruption');
      failing(undefined);
      await migrator(auth, tally).migrate();
      expect(await tallies()).toEqual([10]);
      expect(await recorded()).toEqual([USERS, TALLY, MULTIPLY]);
    },
    60_000,
  );

  it.runIf(driver === 'mysql')(
    'keeps the rows its first step committed alone on another connection and marks the migration, which runs again after `retry`',
    async () => {
      failing('rows');
      await expect(migrator(auth, tally).migrate()).rejects.toThrow(/step refused/);
      expect(await recorded()).toEqual([USERS, TALLY]);
      expect(await tallies()).toEqual([10]);
      expect(await markers()).toEqual([expect.objectContaining({ name: MULTIPLY, connection_name: 'system', direction: 'up' })]);
      failing(undefined);
      await sql`update tally set n = 1`.execute(inspectionConnection(connections, 'system'));
      const resolved = await migrator(auth, tally).resolveInterruption('retry');

      expect(resolved?.retrying).toBeDefined();
      await migrator(auth, tally).migrate({ retrying: resolved!.retrying! });
      expect(await tallies()).toEqual([10]);
      expect(await recorded()).toEqual([USERS, TALLY, MULTIPLY]);
      expect(await markers()).toEqual([]);
    },
    60_000,
  );

  it('publishes no schema with the table of an up() on `default` that failed, and hands the connections back', async () => {
    await expect(migrator(auth, broken).migrate()).rejects.toThrow(/this migration is broken/);
    expect(published.length).toBeGreaterThan(0);
    expect(everPublished('half')).toBe(false);
    expect(connections.metadata().ready).toBe(false);
    // On MySQL the create committed on its own: the table stays, with a marker.
    if (driver === 'mysql') {
      expect(await tablesOf('default')).toContain('half');
      expect(await markers()).toEqual([
        expect.objectContaining({ name: '2026_01_04_000000_create_half_table', connection_name: 'default', direction: 'up' }),
      ]);
    }
  }, 60_000);

  it('publishes only schemas that still hold the table a down() on `default` was refused for taking a column of another migration along', async () => {
    await migrator(badDown).migrate();
    published = [];
    const error = await failure(() => migrator(badDown).rollback());

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(
      /^\[marmeon:D3\] Migration \S+ \(module "bad-down"\) left the database without .*scratch\.kept/,
    );
    expect(published.length).toBeGreaterThan(0);
    expect(published.every((names) => names.includes('leftovers'))).toBe(true);
  }, 60_000);
});
