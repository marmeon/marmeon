import { join } from 'node:path';
import { ConsoleLogger } from '@marmeon/core';
import { Connections, sql } from '@marmeon/database';
import { UPLOADS_TABLE } from '../index.ts';
import { UPLOADS_INFRASTRUCTURE, type UploadDriver } from '../uploads/service.ts';
import { freshMysql, MYSQL_URL, mysqlConnections } from './mysql.ts';

const silent = Object.assign(new ConsoleLogger(), { debug() {}, info() {}, warn() {}, error() {} });

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`). Spelled in parts: a file that only imports this module is not a Postgres test. */
const PGSQL_URL = process.env[`MARMEON_TEST_${'PGSQL_URL'}`];

/** The drivers a suite of the uploads table runs on here: SQLite always, Postgres and MySQL when their URL is set. */
export const uploadDrivers: readonly UploadDriver[] = [
  'sqlite',
  ...(PGSQL_URL ? (['pgsql'] as const) : []),
  ...(MYSQL_URL ? (['mysql'] as const) : []),
];

/** A database with the uploads table, and what the service takes as its `db` option. */
export interface UploadsDatabase {
  readonly connections: Connections;
  /** The connection of the service: the infrastructure one on Postgres and MySQL, as boot hands it. */
  readonly db: () => { db: ReturnType<Connections['get']>; driver: UploadDriver };
  close(): Promise<void>;
}

const TABLE = sql`
  create table ${sql.table(UPLOADS_TABLE)} (
    id varchar(36) primary key, session varchar(64) not null, route varchar(200) not null, field varchar(200) not null,
    disk varchar(100) not null, key varchar(255) not null, name varchar(255) not null, max_bytes bigint not null, size bigint,
    created_at bigint not null, expires_at bigint not null, started_at bigint, uploaded_at bigint, consumed_at bigint
  )
`;

/** A fresh database for `driver`: a SQLite file in `directory`, a new Postgres database, or a MySQL database made by the stub migration. */
export async function uploadsDatabase(driver: UploadDriver, directory: string): Promise<UploadsDatabase> {
  if (driver === 'sqlite') {
    const connections = new Connections({
      connections: { default: { driver: 'sqlite', database: join(directory, 'uploads.sqlite'), managed: false } },
      root: directory,
      logger: silent,
    });

    await TABLE.execute(connections.get());

    return { connections, db: () => ({ db: connections.get(), driver }), close: () => connections.destroy() };
  }

  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_uploads_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;

  if (driver === 'mysql') {
    const fresh = await freshMysql();
    const connections = mysqlConnections(fresh.url);

    return {
      connections,
      db: () => ({ db: connections.infrastructure('default', UPLOADS_INFRASTRUCTURE), driver }),
      close: async () => {
        await connections.destroy();
        await fresh.drop();
      },
    };
  }

  const admin = new Connections({ connections: { default: { driver: 'pgsql', url: PGSQL_URL! } }, root: '/', logger: silent });

  await sql`create database ${sql.id(name)}`.execute(admin.get());
  const url = new URL(PGSQL_URL!);

  url.pathname = `/${name}`;
  const connections = new Connections({
    connections: { default: { driver: 'pgsql', url: url.href, poolMax: 3, managed: false } },
    root: '/',
    logger: silent,
  });

  await TABLE.execute(connections.get());

  return {
    connections,
    db: () => ({ db: connections.infrastructure('default', UPLOADS_INFRASTRUCTURE), driver }),
    close: async () => {
      await connections.destroy();
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    },
  };
}
