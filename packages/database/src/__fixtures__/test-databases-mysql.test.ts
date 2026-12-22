import { randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mysqlConnection } from '../mysql.ts';
import { dropRunMysqlDatabases, runTag } from './test-databases.ts';

const MYSQL_URL = process.env.MARMEON_TEST_MYSQL_URL;

describe.runIf(MYSQL_URL)('dropping the test databases of a run on MySQL', () => {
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
  // The drops run as a user whose privileges end at databases that start with `marmeon_test_` and this test's host: MySQL refuses to drop others, so a
  // selection that went wrong fails the test and does not take a neighbouring run's databases with it. Without a path in its URL the
  // teardown's `marmeon` is the configured name, and the user is never asked to open it.
  const user = `mmt_${host}`;
  const password = randomBytes(12).toString('hex');
  const userUrl = (() => {
    const url = new URL(MYSQL_URL ?? 'mysql://x@127.0.0.1');

    url.username = user;
    url.password = password;
    url.pathname = '';

    return url.toString();
  })();

  async function connect() {
    const { createConnection } = await import('mysql2/promise');

    // The server may need its public key to take the password: fetched by the rule of Marmeon's own connections.
    const { allowPublicKeyRetrieval } = mysqlConnection(MYSQL_URL!);

    return createConnection({ uri: MYSQL_URL!, allowPublicKeyRetrieval: allowPublicKeyRetrieval === true });
  }

  beforeAll(async () => {
    const connection = await connect();

    try {
      await connection.query(`create user '${user}'@'%' identified by '${password}'`);
      await connection.query(`grant all privileges on \`marmeon\\_test\\_${host}%\`.* to '${user}'@'%'`);
      for (const name of names) await connection.query(`create database \`${name}\``);
    } finally {
      await connection.end();
    }
  });

  afterAll(async () => {
    const connection = await connect();

    try {
      for (const name of names) await connection.query(`drop database if exists \`${name}\``);
      await connection.query(`drop user if exists '${user}'@'%'`);
    } finally {
      await connection.end();
    }
  });

  it('drops the databases of its run and of a dead run of its host, and leaves a live run of the same host, marmeon and the system databases', async () => {
    await dropRunMysqlDatabases(userUrl, mine, { host, isAlive: (pid) => pid !== deadPid });
    const connection = await connect();

    try {
      const [rows] = await connection.query('show databases');
      const left = (rows as { Database: string }[]).map((row) => row.Database);

      expect(left).not.toContain(names[0]);
      expect(left).not.toContain(names[2]);
      expect(left).toEqual(
        expect.arrayContaining([names[1], 'marmeon', 'mysql', 'information_schema', 'performance_schema', 'sys']),
      );
    } finally {
      await connection.end();
    }
  });

  it('turns a failure of the sweep into a warning and still drops the run’s own databases', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const connection = await connect();

    try {
      await connection.query(`create database \`${names[0]}\``);
      await expect(
        dropRunMysqlDatabases(userUrl, mine, {
          host,
          isAlive: () => {
            throw new Error('no liveness');
          },
        }),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no liveness'));
      const [rows] = await connection.query('show databases');

      expect((rows as { Database: string }[]).map((row) => row.Database)).not.toContain(names[0]);
    } finally {
      warn.mockRestore();
      await connection.end();
    }
  });

  it('throws when the server cannot be reached for the run’s own databases', async () => {
    await expect(dropRunMysqlDatabases('mysql://nobody:none@127.0.0.1:1/marmeon', mine)).rejects.toThrow();
  });
});
