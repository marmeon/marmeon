import { mkdirSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConsoleLogger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, Migrator, sql } from '@marmeon/database';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import type { Disk } from '../disk.ts';
import { UPLOADS_MIGRATION } from '../uploads/commands.ts';
import { TemporaryUploads, UPLOADS_INFRASTRUCTURE, type UploadsOptions } from '../uploads/service.ts';

/** MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test — the suites that use it name the variable themselves. */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];

const silent = Object.assign(new ConsoleLogger(), { debug() {}, info() {}, warn() {}, error() {} });

export function mysqlConnections(
  url: string,
  { managed = false, poolMax = 4 }: { managed?: boolean; poolMax?: number } = {},
): Connections {
  return new Connections({ connections: { default: { driver: 'mysql', url, poolMax, managed } }, root: '/', logger: silent });
}

/** The `Migrator` of an app whose only module is the uploads stub migration, on `connections` (a managed MySQL connection). */
export function uploadsMigrator(connections: Connections): Migrator {
  const directory = workspaceTempDir('marmeon-uploads-mysql-migrations-');

  mkdirSync(directory, { recursive: true });
  symlinkSync(fileURLToPath(UPLOADS_MIGRATION), join(directory, basename(UPLOADS_MIGRATION.pathname)));
  const config = { connection: 'default' };
  const app = {
    modules: [{ name: 'stubs', migrations: new URL(`file://${directory}/`) }],
    root: workspaceTempDir('marmeon-uploads-mysql-app-'),
    container: { has: () => false, make: () => config },
  };

  return new Migrator(app as never, connections);
}

/**
 * A fresh MySQL database with `temporary_uploads`, made the way an app makes it: through the `Migrator` (MySQL commits at a schema change, so the
 * migration cannot run in a transaction). Without `record` the migrator's own tables go, as the service opens the database unmanaged.
 */
export async function freshMysql({
  collation = 'utf8mb4_0900_bin',
  record = false,
}: { collation?: string; record?: boolean } = {}): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_uploads_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = mysqlConnections(MYSQL_URL!, { poolMax: 1 });

  try {
    await sql`create database ${sql.id(name)} default character set utf8mb4 collate ${sql.raw(collation)}`.execute(admin.get());
  } catch (error) {
    await admin.destroy();
    throw error;
  }

  const url = new URL(MYSQL_URL!);

  url.pathname = `/${name}`;
  const drop = async () => {
    await sql`drop database ${sql.id(name)}`.execute(admin.get());
    await admin.destroy();
  };
  const connections = mysqlConnections(url.href, { managed: true, poolMax: 2 });

  try {
    await uploadsMigrator(connections).migrate();
    if (!record) {
      for (const { table_name } of (
        await sql<{
          table_name: string;
        }>`select table_name as table_name from information_schema.tables where table_schema = database() and table_name <> ${'temporary_uploads'}`.execute(
          connections.get<any>(),
        )
      ).rows) {
        await sql`drop table ${sql.id(table_name)}`.execute(connections.get<any>());
      }
    }

    await connections.destroy();
  } catch (error) {
    await connections.destroy().catch(() => {});
    await drop();
    throw error;
  }

  return { url: url.href, drop };
}

/** The service on a MySQL connection, with limits that leave room unless a test narrows them. */
export function mysqlUploads(
  connections: Connections,
  disk: Disk,
  clock: TestClock,
  limits: Partial<Pick<UploadsOptions, 'maxOpen' | 'maxOpenBytes' | 'maxOpenTotalBytes'>> = {},
  wrap: <T>(db: T) => T = (db) => db,
): TemporaryUploads {
  return new TemporaryUploads({
    sweepConflict: () => undefined,
    sql,
    // The connection the provider hands the service: single statements on a connection of their own, no transactions.
    db: () => ({ db: wrap(connections.infrastructure('default', UPLOADS_INFRASTRUCTURE)), driver: 'mysql' }),
    disk: () => disk,
    clock,
    keys: [new Uint8Array(32).fill(7)],
    lifetimeMilliseconds: 2 * 3_600_000,
    sendWithinSeconds: 900,
    maxOpen: 20,
    maxOpenBytes: 1024 * 1024 * 1024,
    maxOpenTotalBytes: 0,
    receiveUrl: (id) => `/_marmeon/uploads/${id}`,
    ...limits,
  });
}
