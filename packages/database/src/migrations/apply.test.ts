import { sql, type Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Driver } from '../schema/blueprint.ts';
import type { PlanStep } from '../schema/plan.ts';
import { applying, dataOnly, markerOf, reportInterrupted, type ApplyContext } from './apply.ts';
import type { MigrationFile } from './files.ts';

const file: MigrationFile = { name: '2026_05_01_000000_create_things_table', module: 'things', path: '/app/modules/things/migrations/2026_05_01_000000_create_things_table.ts' };
const rows: PlanStep = { kind: 'data', run: async () => undefined };
const ddl: PlanStep = { kind: 'drop', table: 'things', ifExists: true };
const rawOnMysql: PlanStep = { kind: 'raw', statements: { mysql: sql`select 1` } };
const rawNotOnMysql: PlanStep = { kind: 'raw', statements: { mysql: null, pgsql: sql`select 1` } };

/** A context whose connections record what is asked of them; its connections answer a read with `found`, or throw `reads`. */
function contextOf(driver: Driver, options: { found?: boolean; reads?: Error } = {}) {
  const touched: string[] = [];
  const stub = (name: string) => {
    touched.push(name);
    return {
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            executeTakeFirst: async () => {
              if (options.reads) throw options.reads;
              return options.found ? { name: file.name } : undefined;
            },
          }),
        }),
      }),
      deleteFrom: () => ({ where: () => ({ execute: async () => void touched.push('delete') }) }),
    } as unknown as Kysely<any>;
  };
  const context: ApplyContext = { driver: () => driver, db: () => stub('db'), books: () => stub('books'), owner: () => 'ci-1:1' };
  return { context, touched };
}

describe('dataOnly', () => {
  it('is true for data steps and raw steps that send MySQL nothing, and for no step at all', () => {
    expect(dataOnly([rows, rawNotOnMysql])).toBe(true);
    expect(dataOnly([])).toBe(true);
  });

  it('is false for a raw step with a MySQL statement and for a schema step', () => {
    expect(dataOnly([rows, rawOnMysql])).toBe(false);
    expect(dataOnly([ddl])).toBe(false);
  });
});

describe('markerOf', () => {
  it('has no write on a driver that rolls DDL back, and clear and stays leave the database alone', async () => {
    const { context, touched } = contextOf('pgsql');
    const marker = markerOf(context, file, 'default', 'up', 1, [ddl]);
    expect(marker.write).toBeUndefined();
    await marker.clear(context.db('default'));
    expect(await marker.stays()).toBe(false);
    // Only the test's own `db('default')` for the transaction it hands in: no delete, and `stays` never reads `books`.
    expect(touched).toEqual(['db']);
  });

  it('has no write on MySQL for a plan that sends it no statement', async () => {
    const { context, touched } = contextOf('mysql');
    for (const plan of [[], [rawNotOnMysql]]) {
      const marker = markerOf(context, file, 'default', 'up', 1, plan);
      expect(marker.write).toBeUndefined();
      expect(await marker.stays()).toBe(false);
    }
    expect(touched).toEqual([]);
  });

  it('has a write on MySQL for a plan with a statement', () => {
    expect(markerOf(contextOf('mysql').context, file, 'default', 'up', 1, [ddl]).write).toBeTypeOf('function');
  });

  it('says the row stays when the read of it fails: unknown counts as there', async () => {
    const { context } = contextOf('mysql', { reads: new Error('connection lost') });
    const marker = markerOf(context, file, 'default', 'up', 1, [ddl]);
    const written: unknown[] = [];
    const on = { insertInto: () => ({ values: () => ({ execute: async () => void written.push(1) }) }) } as unknown as Kysely<any>;
    await marker.write!(on);
    expect(written).toEqual([1]);
    expect(await marker.stays()).toBe(true);
  });

  it('says the row stays when the read of it fails because the connection cannot be had', async () => {
    const { context } = contextOf('mysql');
    const marker = markerOf({ ...context, books: () => { throw new Error('no connection'); } }, file, 'default', 'up', 1, [ddl], [{ name: file.name, startedAt: 'x' }]);
    expect(await marker.stays()).toBe(true);
  });

  it('says the row is gone when it is not in the table any more', async () => {
    const { context } = contextOf('mysql', { found: false });
    const marker = markerOf(context, file, 'default', 'up', 1, [ddl], [{ name: file.name, startedAt: 'x' }]);
    expect(await marker.stays()).toBe(false);
  });
});

describe('reportInterrupted', () => {
  const left = { name: file.name, module: file.module, connection: 'default', direction: 'up' } as const;

  it('does nothing without a callback, and does not read the marker', async () => {
    let read = false;
    await reportInterrupted({ stays: async () => ((read = true), true) }, undefined, left);
    expect(read).toBe(false);
  });

  it('does not call the callback when the marker is gone', async () => {
    const told: unknown[] = [];
    await reportInterrupted({ stays: async () => false }, (found) => void told.push(found), left);
    expect(told).toEqual([]);
  });

  it('tells the callback what was left, and swallows what it throws', async () => {
    const told: unknown[] = [];
    await reportInterrupted({ stays: async () => true }, (found) => void told.push(found), left);
    expect(told).toEqual([left]);
    await expect(
      reportInterrupted({ stays: async () => true }, () => {
        throw new Error('the callback failed');
      }, left),
    ).resolves.toBeUndefined();
  });
});

describe('applying', () => {
  const connectionOf = (calls: string[]) =>
    ({
      connection: () => ({ execute: async (work: (db: unknown) => Promise<void>) => (calls.push('connection'), work('pinned')) }),
      transaction: () => ({ execute: async (work: (db: unknown) => Promise<void>) => (calls.push('transaction'), work('trx')) }),
    }) as unknown as Kysely<any>;

  it('pins one connection on MySQL', async () => {
    const calls: string[] = [];
    const seen: unknown[] = [];
    await applying({ ...contextOf('mysql').context, db: () => connectionOf(calls) }, 'default', async (db) => void seen.push(db));
    expect(calls).toEqual(['connection']);
    expect(seen).toEqual(['pinned']);
  });

  it('opens a transaction on any other driver', async () => {
    for (const driver of ['sqlite', 'pgsql'] as const) {
      const calls: string[] = [];
      await applying({ ...contextOf(driver).context, db: () => connectionOf(calls) }, 'default', async () => undefined);
      expect(calls).toEqual(['transaction']);
    }
  });
});
