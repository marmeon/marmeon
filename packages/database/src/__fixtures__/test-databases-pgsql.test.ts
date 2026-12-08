import { randomBytes, randomInt } from 'node:crypto';
import type { Logger } from '@marmeon/core';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Connections } from '../connections.ts';
import { PGSQL_URL } from './databases.ts';
import { dropRunPgsqlDatabases, runTag } from './test-databases.ts';

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };

describe.runIf(PGSQL_URL)('dropping the test databases of a run on Postgres', () => {
  // A random host that is never this run's, a pid above any real pid_max for the dead run: a neighbouring test's databases cannot fall.
  // The names carry no tag the real teardown knows, so a run aborted between creating and dropping them leaves them on the server.
  let host = randomBytes(3).toString('hex');

  while (host === runTag().slice(0, 6)) host = randomBytes(3).toString('hex');
  const deadPid = 9_000_000 + randomInt(1_000_000);
  const livePid = 8_000_000 + randomInt(1_000_000);
  const mine = `${host}p${livePid}`;
  const theirs = `${host}p${livePid + 1}`;
  const dead = `${host}p${deadPid}`;
  const names = [`marmeon_test_${mine}_x`, `marmeon_test_${theirs}_x`, `marmeon_test_${dead}_x`];
  // The drops run as a role that owns nothing but these databases: Postgres refuses to drop another's, so a selection that went wrong
  // fails the test and does not take a neighbouring run's databases with it.
  const role = `marmeon_droptest_${host}`;
  const password = randomBytes(12).toString('hex');
  const roleUrl = (() => {
    const url = new URL(PGSQL_URL ?? 'postgres://x@127.0.0.1/marmeon');

    url.username = role;
    url.password = password;

    return url.toString();
  })();

  async function withAdmin<T>(run: (execute: (statement: string) => Promise<string[]>) => Promise<T>): Promise<T> {
    const admin = new Connections({
      connections: { default: { driver: 'pgsql', url: PGSQL_URL!, poolMax: 1 } },
      root: '/',
      logger: quiet,
    });

    try {
      return await run(async (statement) =>
        (await sql<{ datname: string }>`${sql.raw(statement)}`.execute(admin.get())).rows.map((row) => row.datname),
      );
    } finally {
      await admin.destroy();
    }
  }

  beforeAll(async () => {
    await withAdmin(async (execute) => {
      await execute(`create role "${role}" login createdb password '${password}'`);
      for (const name of names) await execute(`create database "${name}" owner "${role}"`);
    });
  });

  afterAll(async () => {
    await withAdmin(async (execute) => {
      for (const name of names) await execute(`drop database if exists "${name}"`);
      await execute(`drop role if exists "${role}"`);
    });
  });

  it('drops the databases of its run and of a dead run of its host, and leaves a live run of the same host, marmeon and the system databases', async () => {
    const left = await withAdmin(async (execute) => {
      await dropRunPgsqlDatabases(roleUrl, mine, { host, isAlive: (pid) => pid !== deadPid });

      return execute('select datname from pg_database');
    });

    expect(left).not.toContain(names[0]);
    expect(left).not.toContain(names[2]);
    expect(left).toEqual(expect.arrayContaining([names[1], 'marmeon', 'postgres']));
  });

  it('turns a failure of the sweep into a warning and still drops the run’s own databases', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await withAdmin((execute) => execute(`create database "${names[0]}" owner "${role}"`));
      await expect(
        dropRunPgsqlDatabases(roleUrl, mine, {
          host,
          isAlive: () => {
            throw new Error('no liveness');
          },
        }),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no liveness'));
      expect(await withAdmin((execute) => execute('select datname from pg_database'))).not.toContain(names[0]);
    } finally {
      warn.mockRestore();
    }
  });

  it('throws when the server cannot be reached for the run’s own databases', async () => {
    await expect(dropRunPgsqlDatabases('postgres://nobody:none@127.0.0.1:1/marmeon', mine)).rejects.toThrow();
  });
});
