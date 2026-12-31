import { Clock, createApplication, Logger, type Application, type ModuleDefinition } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { mkdirSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connections, DatabaseServiceProvider, Migrator, sql, type Migration } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { Mailer, MailServiceProvider, type Mailable } from '@marmeon/mail';
import { MailFake } from '@marmeon/mail/testing';
import { Queue, QueueServiceProvider } from '@marmeon/queue';
import { QUEUE_MIGRATION } from '@marmeon/queue/internal';
import { QueueFake } from '@marmeon/queue/testing';
import * as v from 'valibot';
import { NOTIFICATION_PROOFS_MIGRATION, NOTIFICATIONS_MIGRATION } from '../commands.ts';
import { NotificationServiceProvider } from '../index.ts';
import type { DatabaseInput, Notification, NotificationData, RecipientResolver } from '../notification.ts';
import { tempDir, workspaceTempDir } from '../../../../scripts/test/temp-dir.js';

/** Postgres runs when `MARMEON_TEST_PGSQL_URL` is set (`pnpm test:pgsql`). */
export const PGSQL_URL = process.env.MARMEON_TEST_PGSQL_URL;
/**
 * MySQL runs when the variable of `pnpm test:mysql` is set. Spelled in parts: a file that only imports this module is not a MySQL test. The
 * test files that use `drivers` name the variable themselves, which is what selects them for the MySQL project.
 */
export const MYSQL_URL = process.env[`MARMEON_TEST_${'MYSQL_URL'}`];
/** The drivers a suite runs on: SQLite, and the servers whose variable is set. */
export const drivers: readonly ('sqlite' | 'pgsql' | 'mysql')[] = [
  'sqlite',
  ...(PGSQL_URL ? (['pgsql'] as const) : []),
  ...(MYSQL_URL ? (['mysql'] as const) : []),
];
export type TestDriver = (typeof drivers)[number];

export const KEY = 'base64:J1THMmM0weaSNoc1xHnSWExHWTxE/5A9NwgE4YJajvY=';
export const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent } as unknown as Logger;

export interface Member {
  readonly id: number;
  readonly name: string;
  readonly email: string;
  readonly verified: boolean;
  readonly locale: string;
}

declare module '../notification.ts' {
  interface NotificationRecipients {
    member: Member;
    team: { readonly id: string; readonly name: string };
  }
}

export const MEMBERS = new Map<number, Member>([
  [1, { id: 1, name: 'Ada', email: 'ada@example.com', verified: true, locale: 'de' }],
  [2, { id: 2, name: 'Alan', email: 'alan@example.com', verified: false, locale: 'en' }],
  [3, { id: 3, name: 'Grace', email: 'grace@example.com', verified: true, locale: 'en' }],
]);

/** Finds members — and says their language. */
export class Members implements RecipientResolver<'member'> {
  async find(id: number): Promise<Member | undefined> {
    return MEMBERS.get(id);
  }

  locale(member: Member): string {
    return member.locale;
  }
}

export class ShippedMail implements Mailable {
  readonly member: Member;
  readonly orderId: string;
  readonly locale: string;

  constructor(member: Member, orderId: string, locale: string) {
    this.member = member;
    this.orderId = orderId;
    this.locale = locale;
  }

  envelope() {
    return { to: this.member.email, subject: `${this.locale === 'de' ? 'Versandt' : 'Shipped'}: ${this.orderId}` };
  }

  content() {
    return { html: `<p>${this.orderId}</p>`, text: this.orderId };
  }
}

/** Database for everyone, a mail only for verified members. */
export class OrderShipped implements Notification<'member'> {
  static readonly notification = 'shop.order-shipped';
  static readonly schema = v.object({ orderId: v.string(), carrier: v.optional(v.string()) });
  static readonly database = v.object({ orderId: v.string() });
  static readonly queue = { queue: 'mail', tries: 2, backoff: 5 };

  via(member: Member) {
    return member.verified ? (['database', 'mail'] as const) : (['database'] as const);
  }

  toDatabase(data: NotificationData<typeof OrderShipped>): DatabaseInput<typeof OrderShipped> {
    return { orderId: data.orderId };
  }

  toMail(member: Member, data: NotificationData<typeof OrderShipped>, t: { readonly locale: string }) {
    return new ShippedMail(member, data.orderId, t.locale);
  }
}

/** Only a row. */
export class Welcome implements Notification<'member'> {
  static readonly notification = 'shop.welcome';
  static readonly schema = v.object({ code: v.string() });
  static readonly database = v.object({ code: v.string() });

  via() {
    return ['database'] as const;
  }

  toDatabase(data: NotificationData<typeof Welcome>) {
    return { code: data.code };
  }
}

/** A channel nobody has. */
export class Faxed {
  static readonly notification = 'shop.faxed';
  static readonly schema = v.object({});

  via() {
    return ['fax'];
  }
}

export interface TestApp extends Application {
  readonly clock: TestClock;
  readonly mail: MailFake;
  readonly queue: QueueFake | undefined;
  readonly connections: Connections;
  close(): Promise<void>;
}

/** A fresh database per app: SQLite in memory, or a new Postgres database (dropped by `close()`). */
async function freshDatabase(
  driver: TestDriver,
  proofs: boolean,
): Promise<{ env: Record<string, string>; drop: () => Promise<void> }> {
  if (driver === 'mysql') return mysqlDatabase(proofs);
  if (driver === 'sqlite')
    return { env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' }, drop: async () => {} };
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Connections({ connections: { default: { driver: 'pgsql', url: PGSQL_URL! } }, root: '/', logger: silent });

  await sql`create database ${sql.id(name)}`.execute(admin.get());
  const url = new URL(PGSQL_URL!);

  url.pathname = `/${name}`;

  return {
    env: { DB_MANAGED: 'false', DB_DRIVER: 'pgsql', DB_URL: url.href, DB_POOL_MAX: '3' },
    drop: async () => {
      await sql`drop database ${sql.id(name)} with (force)`.execute(admin.get());
      await admin.destroy();
    },
  };
}

/** An app on `DB_DRIVER=mysql` on a fresh MySQL database: the store, the inbox and the transactions of the app all run on it. */
async function mysqlDatabase(proofs: boolean): Promise<{ env: Record<string, string>; drop: () => Promise<void> }> {
  const fresh = await freshMysql({ proofs });

  return {
    // The database of the test has no `jobs` table (the queue's stub migration is not run on it): the tests that need a database queue are for the other drivers.
    env: { DB_MANAGED: 'false', DB_DRIVER: 'mysql', DB_URL: fresh.url, DB_POOL_MAX: '4', QUEUE_DRIVER: 'sync' },
    drop: fresh.drop,
  };
}

/**
 * The `Migrator` of an app whose only module is the notifications stub migrations, on `connections` (a managed MySQL connection).
 * `proofs: false` is an app that has not migrated the delivery proofs.
 */
export function notificationsMigrator(connections: Connections, { proofs = true }: { proofs?: boolean } = {}): Migrator {
  const directory = workspaceTempDir('marmeon-notifications-mysql-migrations-');

  mkdirSync(directory, { recursive: true });
  for (const file of proofs ? [NOTIFICATIONS_MIGRATION, NOTIFICATION_PROOFS_MIGRATION] : [NOTIFICATIONS_MIGRATION])
    symlinkSync(fileURLToPath(file), join(directory, basename(file.pathname)));
  const config = {
    driver: 'database',
    connection: 'default',
    failed: { driver: 'database', connection: 'default' },
    connections: { database: { connection: 'default' } },
  };
  const app = {
    modules: [{ name: 'stubs', migrations: new URL(`file://${directory}/`) }],
    root: workspaceTempDir('marmeon-notifications-mysql-app-'),
    container: { has: () => false, make: () => config },
  };

  return new Migrator(app as never, connections);
}

/**
 * A fresh MySQL database with `notifications` and, unless `proofs: false`, the delivery proofs, made the way an app makes it: through the `Migrator` (MySQL commits at a schema change, so the
 * migration cannot run in the transaction `runMigration` opens). Without `record` the migrator's own tables go, as the app opens the database unmanaged.
 */
export async function freshMysql({
  collation = 'utf8mb4_0900_bin',
  record = false,
  proofs = true,
}: { collation?: string; record?: boolean; proofs?: boolean } = {}): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_notifications_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new Connections({
    connections: { default: { driver: 'mysql', url: MYSQL_URL!, poolMax: 1, managed: false } },
    root: '/',
    logger: silent,
  });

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
  const connections = new Connections({
    connections: { default: { driver: 'mysql', url: url.href, poolMax: 2 } },
    root: '/',
    logger: silent,
  });

  try {
    await notificationsMigrator(connections, { proofs }).migrate();
    if (!record) {
      for (const { table_name } of (
        await sql<{
          table_name: string;
        }>`select table_name as table_name from information_schema.tables where table_schema = database() and table_name not in ('notifications', 'notification_delivery_proofs')`.execute(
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

/**
 * An app with notifications, mail (faked), a queue (faked unless `queue: 'database'`) and the members resolver, migrated:
 * `notifications`, `notification_delivery_proofs` (not with `proofs: false`), `jobs` (MySQL has no `jobs` table here, and `queue: 'database'` is refused).
 */
export async function notificationApp(
  driver: TestDriver,
  options: {
    notifications?: ModuleDefinition['notifications'];
    recipients?: ModuleDefinition['recipients'];
    queue?: 'fake' | 'database';
    logger?: Logger;
    proofs?: boolean;
  } = {},
): Promise<TestApp> {
  if (driver === 'mysql' && options.queue === 'database')
    throw new Error('notificationApp: MySQL has no jobs table in this fixture, so a database queue cannot run on it.');
  const proofs = options.proofs ?? true;
  const database = await freshDatabase(driver, proofs);
  const clock = new TestClock();
  const mail = new MailFake();
  let queue: QueueFake | undefined;
  const application = await createApplication(
    {
      root: tempDir('marmeon-notifications-app-'),
      discover: false,
      providers: [
        DatabaseServiceProvider,
        EncryptionServiceProvider,
        QueueServiceProvider,
        MailServiceProvider,
        NotificationServiceProvider,
      ],
      modules: [
        {
          name: 'shop',
          notifications: options.notifications ?? [OrderShipped, Welcome],
          recipients: options.recipients ?? { member: Members },
        },
      ],
    },
    {
      env: { ...database.env, APP_KEY: KEY, NODE_ENV: 'test' },
      override: (container) => {
        container.instance(Clock, clock);
        container.instance(Logger, options.logger ?? silent);
        container.instance(Mailer, mail);
        if (options.queue !== 'database') {
          queue = new QueueFake(container);
          container.instance(Queue, queue);
        }
      },
    },
  );
  const connections = application.container.make(Connections);

  if (driver !== 'mysql')
    for (const file of [NOTIFICATIONS_MIGRATION, ...(proofs ? [NOTIFICATION_PROOFS_MIGRATION] : []), QUEUE_MIGRATION])
      await runMigration(connections, ((await import(file.href)) as { default: Migration }).default);

  return Object.assign(application, {
    clock,
    mail,
    queue,
    connections,
    close: async () => {
      await application.shutdown();
      await database.drop();
    },
  });
}
