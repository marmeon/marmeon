import { join } from 'node:path';
import { Redactor, type ModuleDefinition } from '@marmeon/core';
import { channels, type DbQueryMessage } from '@marmeon/core/diagnostics';
import { describe, expect, it } from 'vitest';
import { appOf, driversWithMysql, freshDatabase, silent } from './__fixtures__/databases.ts';
import { Connections, Migrator } from './index.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// A statement can run while a connection does not know all its tables with secret columns: on the infrastructure pool before any
// query of the app has loaded the schema (a session written in a process's first request), or in a migration's data step that writes
// a table the same migration creates. It is marked as touching secrets all the same: its parameters may hold the value.
// Postgres runs in `pnpm test:pgsql` (MARMEON_TEST_PGSQL_URL), MySQL in `pnpm test:mysql` (MARMEON_TEST_MYSQL_URL).

const fixtures = (name: string) => new URL(`./__fixtures__/migrations/${name}/`, import.meta.url);
const modules: ModuleDefinition[] = [
  { name: 'auth', migrations: fixtures('auth') },
  { name: 'accounts', migrations: fixtures('accounts') },
];
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$infrastructure-marker';

/** A database two `Connections` share, as two processes do: SQLite as a file, not one connection's memory. */
async function sharedDatabase(driver: 'sqlite' | 'pgsql' | 'mysql', root: string) {
  return driver === 'sqlite' ? { options: { driver: 'sqlite' as const, database: join(root, 'app.sqlite') }, drop: async () => {} } : await freshDatabase(driver);
}

/** Every `db.query` message of `app` while `work` runs. */
async function messagesOf(app: ReturnType<typeof appOf>, work: () => Promise<unknown>): Promise<DbQueryMessage[]> {
  const seen: DbQueryMessage[] = [];
  const off = channels.subscribe(app, 'db.query', { end: (message) => void seen.push(message) });
  try {
    await work();
  } finally {
    off();
  }
  return seen;
}

// SQLite's infrastructure connection runs on the main driver, which loads the schema before the statement: only the servers have a
// pool of its own that does not.
const servers = driversWithMysql.filter((driver) => driver !== 'sqlite');

describe.each(servers)('the secret mark of infrastructure statements on %s', (driver) => {
  it('marks a statement on a secret table before the schema is loaded, so its parameters are masked', async () => {
    const root = workspaceTempDir('marmeon-infrastructure-secrets-');
    const app = appOf(modules, root);
    const fresh = await sharedDatabase(driver, root);
    try {
      const migrating = new Connections({ connections: { default: fresh.options }, root, logger: silent, app });
      try {
        await new Migrator(app, migrating).migrate();
      } finally {
        await migrating.destroy();
      }

      // A new process: nothing has loaded the schema yet.
      const connections = new Connections({ connections: { default: fresh.options }, root, logger: silent, app });
      try {
        const readyWhenLogged: boolean[] = [];
        const off = channels.subscribe(app, 'db.query', { end: () => void readyWhenLogged.push(connections.metadata().ready) });
        const seen = await messagesOf(app, () => connections.infrastructure().insertInto('accounts').values({ email: 'ada@example.com', password: HASH }).execute()).finally(off);
        expect(readyWhenLogged).toEqual([false]);
        expect(seen).toHaveLength(1);
        expect(seen[0]!.parameters).toContain(HASH);
        expect(seen[0]!.secret).toBe(true);
        expect(JSON.stringify(new Redactor().query(seen[0]!))).not.toContain('infrastructure-marker');

        // Once the schema is known, a statement on a table without secret columns keeps its parameters.
        await connections.get<any>().selectFrom('users').select('id').execute();
        const plain = await messagesOf(app, async () => {
          await connections.infrastructure().selectFrom('users').select('id').where('name', '=', 'plain-marker').execute();
          await connections.infrastructure().selectFrom('accounts').select('id').where('email', '=', 'ada@example.com').execute();
        });
        expect(plain.map((message) => [message.parameters, message.secret])).toEqual([
          [['plain-marker'], false],
          [['ada@example.com'], true],
        ]);
      } finally {
        await connections.destroy();
      }
    } finally {
      await fresh.drop();
    }
  }, 60_000);
});

describe.each(driversWithMysql)('the secret mark of a migration on %s', (driver) => {
  it('marks the data and raw steps that write a secret column of a table their own migration creates, up and down', async () => {
    const root = workspaceTempDir('marmeon-migration-step-secrets-');
    const app = appOf([{ name: 'keys', migrations: fixtures('secret-data-step') }], root);
    const fresh = await sharedDatabase(driver, root);
    try {
      const connections = new Connections({ connections: { default: fresh.options }, root, logger: silent, app });
      try {
        const migrator = new Migrator(app, connections);
        const up = await messagesOf(app, () => migrator.migrate());
        const down = await messagesOf(app, () => migrator.rollback({ steps: 1 }));
        for (const [messages, marker] of [[up, 'data-step-marker'], [up, 'raw-step-marker'], [down, 'down-step-marker']] as const) {
          const written = messages.filter((message) => message.parameters.includes(marker));
          expect(written.map((message) => message.secret), marker).toEqual([true]);
          expect(JSON.stringify(new Redactor().query(written[0]!))).not.toContain(marker);
        }

        // Once the migrations have run, a statement on a table without secret columns keeps its parameters.
        const after = await messagesOf(app, () => connections.get<any>().selectFrom('migrations').select('name').where('name', '=', 'plain-marker').execute());
        expect(after.map((message) => [message.parameters, message.secret])).toEqual([[['plain-marker'], false]]);
      } finally {
        await connections.destroy();
      }
    } finally {
      await fresh.drop();
    }
  }, 60_000);
});
