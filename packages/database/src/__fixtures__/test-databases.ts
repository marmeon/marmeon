import { createHash } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Logger } from '@marmeon/core';
import { sql } from 'kysely';
import { Connections } from '../connections.ts';
import { mysqlConnection } from '../mysql.ts';
import { PGSQL_URL } from './databases.ts';

/** Its statements are not worth a line; a failure is. */
const quiet: Logger = {
  debug() {},
  info() {},
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
  child: () => quiet,
};

/** Where the sweep looks for a run's tag in a database name: `_<6 hex of the host>p<pid>_`; a longer pid is none (it is kept). */
const RUN_TAG = /_([0-9a-f]{6})p([1-9]\d{0,6})_/;

/**
 * What the processes that can see each other share: the first label of the host name (what follows the first dot changes with the
 * network on a laptop, `….fritz.box` or `….local`) and, where there is one, the pid namespace (a container on the host network shares
 * the name but not the processes, so it must not judge this host's runs dead).
 */
export function hostIdentity(
  readLink: (path: string) => string = (path) => readlinkSync(path, 'utf8'),
  host: string = hostname(),
): string {
  let namespace = '';

  try {
    namespace = readLink('/proc/self/ns/pid');
  } catch {
    // No such file (macOS, Windows): one pid space per host name.
  }

  return `${host.split('.')[0]}|${namespace}`;
}

/**
 * Names every test database of this run (`…_<tag>_…`): the tag is the hash of the host plus the process id, so another run, in this
 * checkout or on another one, has another. The `_` after the tag keeps `p482` from matching `p4821`.
 */
export function runTag(host: string = hostIdentity(), pid: number = process.pid): string {
  return `${createHash('sha1').update(host).digest('hex').slice(0, 6)}p${pid}`;
}

const TAG = runTag();

/** Whether the process `pid` may still run: only `ESRCH` says it is gone, any other answer (a process of someone else, a bad pid) keeps its databases. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Of the server's databases, the ones the run `tag` created, whatever their kind (`<name>_…_<tag>_…`) — never `name` itself. */
export function ownDatabases(databases: readonly string[], name: string, tag: string = TAG): string[] {
  return databases.filter((database) => database !== name && database.startsWith(`${name}_`) && database.includes(`_${tag}_`));
}

/**
 * Of the server's databases, the ones of a run on this host (`host` is the 6-hex hash, not the host name) whose process is gone and is
 * not `own`. A database of another host, an older tag format or no tag stays: whether its run is over is unknown.
 */
export function abandonedDatabases(
  databases: readonly string[],
  name: string,
  host: string,
  isAlive: (pid: number) => boolean,
  own: number = process.pid,
): string[] {
  return databases.filter((database) => {
    if (database === name || !database.startsWith(`${name}_`)) return false;
    const match = RUN_TAG.exec(database);

    if (!match || match[1] !== host) return false;
    const pid = Number(match[2]);

    return pid !== own && !isAlive(pid);
  });
}

/** How the sweep tells a run on this host that is over from one that goes on. */
export type Sweep = { host: string; isAlive: (pid: number) => boolean };

const HOST = runTag().slice(0, 6);

/** Whether the sweep may drop `database`: its tag names `host` (checked again right before the drop, whatever was selected). */
function taggedFor(database: string, host: string): boolean {
  return RUN_TAG.exec(database)?.[1] === host;
}

/**
 * Vitest global setup of the repository (`vitest.config.ts`). It tags the run's databases (`MARMEON_TEST_DATABASE_TAG`, which the
 * workers inherit) with the host and the process id. After a run with Postgres (`pnpm test:pgsql`) it drops, on the server of
 * `MARMEON_TEST_PGSQL_URL` and nowhere else, every database carrying this run's tag, and then the databases of runs of this host
 * whose process is gone (a crash, a removed worktree); with MySQL (`pnpm test:mysql`) it does the same on the MySQL URL variable's
 * server. It drops only databases that start with the configured name and an underscore and carry a run tag, never the configured
 * database itself; two runs at once, in one checkout or in several, leave each other's databases alone, and the sweep leaves a run
 * that still lives on this host and pid namespace alone. What remains: two machines that share one server and whose host names
 * share the first label (before the first dot), with the same pid namespace or none, and a hash collision of two host names. A
 * failure of the sweep is a warning.
 */
export function setup(): void {
  process.env.MARMEON_TEST_DATABASE_TAG = TAG;
}

/** Both servers are cleaned whatever the other does; the first failure is thrown afterwards. */
export async function teardown(): Promise<void> {
  const failures: unknown[] = [];
  const sweep: Sweep = { host: HOST, isAlive: alive };

  for (const drop of [
    async () => {
      const mysqlUrl = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];

      if (mysqlUrl) await dropRunMysqlDatabases(mysqlUrl, TAG, sweep);
    },
    async () => {
      if (PGSQL_URL) await dropRunPgsqlDatabases(PGSQL_URL, TAG, sweep);
    },
  ]) {
    try {
      await drop();
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0) throw failures[0];
}

/**
 * On the MySQL server at `url` (the database name read from it): the databases of the run `tag`, then, with `sweep`, those of
 * abandoned runs of the host. A name without `_<tag>_` is never dropped by the first step, whatever the selection says.
 */
export async function dropRunMysqlDatabases(url: string, tag: string, sweep?: Sweep): Promise<void> {
  const name = new URL(url).pathname.slice(1) || 'marmeon';

  await dropMysqlDatabases(
    url,
    (databases) => ownDatabases(databases, name, tag).filter((database) => database.includes(`_${tag}_`)),
    sweep &&
      ((databases) =>
        abandonedDatabases(databases, name, sweep.host, sweep.isAlive).filter((database) => taggedFor(database, sweep.host))),
  );
}

/**
 * Drops, on the MySQL server at `url`, the databases `pick` chooses among the server's, then those `sweep` chooses (a failure there is
 * a warning). The driver is used directly: no statement
 * here goes through a MySQL connection layer. The callback API, in a promise of its own: the promise API of `mysql2` captures a stack on a
 * failed connect, which crashes Vite's source-map handling in a global setup and hides the cause (`code.charCodeAt is not a function`).
 */
async function dropMysqlDatabases(
  url: string,
  pick: (databases: readonly string[]) => string[],
  sweep?: (databases: readonly string[]) => string[],
): Promise<void> {
  const { createConnection } = await import('mysql2');
  // The server may need its public key to take the password: fetched by the rule of Marmeon's own connections.
  const { allowPublicKeyRetrieval } = mysqlConnection(url);
  const connection = createConnection({ uri: url, allowPublicKeyRetrieval: allowPublicKeyRetrieval === true });
  const query = <Row>(statement: string) =>
    new Promise<Row[]>((resolve, reject) =>
      connection.query(statement, (error, rows) =>
        error ? reject(new Error(error.message, { cause: error })) : resolve(rows as Row[]),
      ),
    );
  const drop = async (databases: string[]) => {
    for (const database of databases) await query(`drop database if exists ${connection.escapeId(database)}`);
  };

  try {
    const own = (await query<{ Database: string }>('show databases')).map((row) => row.Database);

    await drop(pick(own));
    if (sweep) {
      try {
        await drop(sweep((await query<{ Database: string }>('show databases')).map((row) => row.Database)));
      } catch (error) {
        console.warn(`Sweeping abandoned test databases failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    connection.destroy();
  }
}

/** The Postgres twin of `dropRunMysqlDatabases`: the run `tag`'s databases, then with `sweep` the abandoned runs' of the host. */
export async function dropRunPgsqlDatabases(url: string, tag: string, sweep?: Sweep): Promise<void> {
  const name = new URL(url).pathname.slice(1) || 'marmeon';
  const admin = new Connections({ connections: { default: { driver: 'pgsql', url, poolMax: 1 } }, root: '/', logger: quiet });
  const list = async () =>
    (await sql<{ datname: string }>`select datname from pg_database`.execute(admin.get())).rows.map((row) => row.datname);
  const drop = async (databases: string[]) => {
    for (const datname of databases) await sql`drop database if exists ${sql.id(datname)} with (force)`.execute(admin.get());
  };

  try {
    await drop(ownDatabases(await list(), name, tag).filter((database) => database.includes(`_${tag}_`)));
    if (sweep) {
      try {
        await drop(
          abandonedDatabases(await list(), name, sweep.host, sweep.isAlive).filter((database) => taggedFor(database, sweep.host)),
        );
      } catch (error) {
        console.warn(`Sweeping abandoned test databases failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await admin.destroy();
  }
}
