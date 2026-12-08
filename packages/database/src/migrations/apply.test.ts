import { sql, type Kysely } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Driver } from '../schema/blueprint.ts';
import type { PlanStep } from '../schema/plan.ts';
import { applying, applyMigration, dataOnly, markerOf, reportInterrupted, type ApplyContext } from './apply.ts';
import type { MigrationFile } from './files.ts';

// Making the record of migrations is logged beside the statements the stub connections see, to show where it happens in the order.
const state = vi.hoisted(() => ({ log: [] as string[] }));

vi.mock('../migration-state.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../migration-state.ts')>()),
  createMigrationsTable: async () => void state.log.push('create record'),
}));

const file: MigrationFile = {
  name: '2026_05_01_000000_create_things_table',
  module: 'things',
  path: '/app/modules/things/migrations/2026_05_01_000000_create_things_table.ts',
};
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
  const context: ApplyContext = {
    driver: () => driver,
    db: () => stub('db'),
    books: () => stub('books'),
    owner: () => 'ci-1:1',
    heartbeat: async () => undefined,
  };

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
    const on = {
      insertInto: () => ({ values: () => ({ execute: async () => void written.push(1) }) }),
    } as unknown as Kysely<any>;

    await marker.write!(on);
    expect(written).toEqual([1]);
    expect(await marker.stays()).toBe(true);
  });

  it('says the row stays when the read of it fails because the connection cannot be had', async () => {
    const { context } = contextOf('mysql');
    const marker = markerOf(
      {
        ...context,
        books: () => {
          throw new Error('no connection');
        },
      },
      file,
      'default',
      'up',
      1,
      [ddl],
      [{ name: file.name, startedAt: 'x' }],
    );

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
      reportInterrupted(
        { stays: async () => true },
        () => {
          throw new Error('the callback failed');
        },
        left,
      ),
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

describe('applyMigration', () => {
  beforeEach(() => {
    state.log.length = 0;
  });

  const { log } = state;
  const lost = new Error('lock lost');

  /**
   * A connection whose statements and transactions are logged in the order they happen. Its marker table answers "the row is there" when
   * asked (`found`): whether it is asked at all is up to the migration (its `written`).
   */
  function connectionOf(found: boolean): Kysely<any> {
    const trx = {
      insertInto: (table: string) => ({
        values: () => ({
          execute: async () => void log.push(`insert ${table}`),
          onDuplicateKeyUpdate: () => ({ execute: async () => void log.push(`upsert ${table}`) }),
        }),
      }),
      deleteFrom: (table: string) => ({ where: () => ({ execute: async () => void log.push(`delete ${table}`) }) }),
      selectFrom: () => ({
        select: () => ({ where: () => ({ executeTakeFirst: async () => (found ? { name: file.name } : undefined) }) }),
      }),
    };

    return {
      ...trx,
      transaction: () => ({
        execute: async (work: (trx: unknown) => Promise<void>) => {
          log.push('begin');
          try {
            await work(trx);
          } catch (error) {
            log.push('rollback');
            throw error;
          }

          log.push('commit');
        },
      }),
      connection: () => ({
        execute: async (work: (db: unknown) => Promise<void>) => {
          log.push('pin');
          await work(trx);
        },
      }),
    } as unknown as Kysely<any>;
  }

  /**
   * A context whose `db(name)` logs `db:<name>`, whose heartbeat logs `heartbeat:trx` or `heartbeat:bare` only after an await (a call nobody
   * awaited then shows in the order) and throws `lost` as its `loseAt`th call, and whose `books(name)` logs `books:<name>`. The marker table always answers "the row is there".
   */
  function harness(driver: Driver, options: { loseAt?: number } = {}): ApplyContext {
    let beats = 0;

    return {
      driver: () => driver,
      db: (name) => (log.push(`db:${name}`), connectionOf(true)),
      books: (name) => (log.push(`books:${name}`), connectionOf(true)),
      owner: () => 'ci-1:1',
      heartbeat: async (on) => {
        await Promise.resolve();
        log.push(on ? 'heartbeat:trx' : 'heartbeat:bare');
        if (++beats === options.loseAt) throw lost;
      },
    };
  }

  /** Runs the plan: writes the marker first where it is given one, as the real `execute` does. */
  const scheduled = (extra: object = {}) => ({
    file,
    connection: 'default',
    plan: [ddl],
    batch: 3,
    execute: async (on: Kysely<any>, first?: (on: Kysely<any>) => Promise<void>) => {
      await first?.(on);
      log.push('execute');
    },
    reported: { name: file.name, module: file.module },
    ...extra,
  });
  const up = (extra: object = {}) => ({ ...scheduled(extra), direction: 'up' as const, checksum: 'abc', createsRecord: false });
  const down = (extra: object = {}) => ({ ...scheduled(extra), direction: 'down' as const });

  it('executes, takes the heartbeat and then records, all in one transaction, on a driver that rolls DDL back', async () => {
    await applyMigration(harness('pgsql'), up());
    expect(log).toEqual(['db:default', 'begin', 'execute', 'heartbeat:trx', 'insert migrations', 'commit']);
  });

  it('deletes the record row of a migration undone by its down()', async () => {
    await applyMigration(harness('pgsql'), down());
    expect(log).toEqual(['db:default', 'begin', 'execute', 'heartbeat:trx', 'delete migrations', 'commit']);
  });

  it('runs the plan on its own connection and records on default in a second transaction when the plan is for another connection', async () => {
    await applyMigration(harness('pgsql'), up({ connection: 'system' }));
    expect(log).toEqual([
      'db:system',
      'begin',
      'execute',
      'heartbeat:bare',
      'commit',
      'db:default',
      'begin',
      'heartbeat:trx',
      'insert migrations',
      'commit',
    ]);
  });

  it('makes the record of migrations first in the transaction that records the first migration, on both paths', async () => {
    await applyMigration(harness('pgsql'), { ...up(), createsRecord: true });
    expect(log).toEqual(['db:default', 'begin', 'create record', 'execute', 'heartbeat:trx', 'insert migrations', 'commit']);
    log.length = 0;
    await applyMigration(harness('pgsql'), { ...up({ connection: 'system' }), createsRecord: true });
    expect(log).toEqual([
      'db:system',
      'begin',
      'execute',
      'heartbeat:bare',
      'commit',
      'db:default',
      'begin',
      'create record',
      'heartbeat:trx',
      'insert migrations',
      'commit',
    ]);
  });

  it('rethrows the error of the migration itself, and records nothing', async () => {
    const boom = new Error('boom');

    await expect(
      applyMigration(
        harness('pgsql'),
        up({
          execute: async () => {
            log.push('execute');
            throw boom;
          },
        }),
      ),
    ).rejects.toBe(boom);
    expect(log).toEqual(['db:default', 'begin', 'execute', 'rollback']);
  });

  it('refuses a direction it does not know before any statement', async () => {
    await expect(applyMigration(harness('mysql'), { ...up(), direction: 'sideways' as never })).rejects.toThrow(
      'Unknown direction sideways',
    );
    expect(log).toEqual([]);
  });

  describe('a lock lost', () => {
    it('rolls the one transaction back before the record row is written', async () => {
      await expect(applyMigration(harness('pgsql', { loseAt: 1 }), up())).rejects.toBe(lost);
      expect(log).toEqual(['db:default', 'begin', 'execute', 'heartbeat:trx', 'rollback']);
    });

    it('after the plan on another connection rolls that back and opens no second transaction', async () => {
      await expect(applyMigration(harness('pgsql', { loseAt: 1 }), up({ connection: 'system' }))).rejects.toBe(lost);
      expect(log).toEqual(['db:system', 'begin', 'execute', 'heartbeat:bare', 'rollback']);
    });

    it('before the record row of a plan on another connection leaves the plan committed and no record', async () => {
      await expect(applyMigration(harness('pgsql', { loseAt: 2 }), up({ connection: 'system' }))).rejects.toBe(lost);
      expect(log).toEqual([
        'db:system',
        'begin',
        'execute',
        'heartbeat:bare',
        'commit',
        'db:default',
        'begin',
        'heartbeat:trx',
        'rollback',
      ]);
    });
  });

  describe('the marker on MySQL', () => {
    it("is written through the migrator's own connection before the plan of another connection, and deleted in the transaction of the record", async () => {
      await applyMigration(harness('mysql'), up({ connection: 'system' }));
      expect(log).toEqual([
        'db:system',
        'pin',
        'books:default',
        'insert migration_interruption',
        'execute',
        'heartbeat:bare',
        'db:default',
        'begin',
        'heartbeat:trx',
        'insert migrations',
        'delete migration_interruption',
        'commit',
      ]);
    });

    it('is the first statement of the transaction of a migration of rows alone, and deleted with its record', async () => {
      await applyMigration(harness('mysql'), up({ plan: [rows] }));
      expect(log).toEqual([
        'db:default',
        'begin',
        'insert migration_interruption',
        'execute',
        'heartbeat:trx',
        'insert migrations',
        'delete migration_interruption',
        'commit',
      ]);
    });

    it('is deleted with the record row of a down() too', async () => {
      await applyMigration(harness('mysql'), down({ plan: [rows] }));
      expect(log).toEqual([
        'db:default',
        'begin',
        'insert migration_interruption',
        'execute',
        'heartbeat:trx',
        'delete migrations',
        'delete migration_interruption',
        'commit',
      ]);
    });

    it('replaces the row `retry` left, on an up() only', async () => {
      const retrying = [{ name: file.name, startedAt: '2026-05-01T00:00:00.000Z' }];

      await applyMigration(harness('mysql'), up({ plan: [rows], retrying }));
      expect(log).toContain('upsert migration_interruption');
      log.length = 0;
      await applyMigration(harness('mysql'), down({ plan: [rows], retrying }));
      expect(log).toContain('insert migration_interruption');
      expect(log).not.toContain('upsert migration_interruption');
    });
  });

  it('tells onInterrupted the name and module only, whatever else the row or file it was given has', async () => {
    const told: unknown[] = [];
    const run = applyMigration(
      harness('mysql'),
      down({
        plan: [rawOnMysql],
        execute: async (on: Kysely<any>, first?: (on: Kysely<any>) => Promise<void>) => {
          await first?.(on);
          throw new Error('boom');
        },
        reported: { ...file, path: '/app/x.ts', batch: 1 },
        onInterrupted: (left: unknown) => void told.push(left),
      }),
    );

    await expect(run).rejects.toThrow('boom');
    expect(told).toEqual([{ name: file.name, module: file.module, connection: 'default', direction: 'down' }]);
  });

  it('does not tell onInterrupted of a failure that left no marker', async () => {
    const told: unknown[] = [];
    const run = applyMigration(
      harness('pgsql'),
      down({
        execute: async () => {
          throw new Error('boom');
        },
        onInterrupted: (left: unknown) => void told.push(left),
      }),
    );

    await expect(run).rejects.toThrow('boom');
    expect(told).toEqual([]);
  });
});
