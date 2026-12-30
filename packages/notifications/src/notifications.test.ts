import { readdirSync, readFileSync } from 'node:fs';
import { createApplication, Logger } from '@marmeon/core';
import { channels } from '@marmeon/core/diagnostics';
import {
  Connections,
  DatabaseServiceProvider,
  InvalidCursorError,
  isUniqueViolation,
  sql,
  type Migration,
} from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { Encrypter } from '@marmeon/encryption';
import { Queue } from '@marmeon/queue';
import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  drivers,
  Faxed,
  KEY,
  Members,
  notificationApp,
  OrderShipped,
  ShippedMail,
  silent,
  Welcome,
  type TestApp,
} from './__fixtures__/app.ts';
import { Inbox, notificationData } from './inbox.ts';
import { NotificationChannels } from './channels.ts';
import { NotificationFake } from './fake.ts';
import { SendQueuedNotification } from './job.ts';
import { NotificationDeliverer, Notifications } from './notifications.ts';
import { NOTIFICATION_PROOFS_MIGRATION, PruneNotificationsCommand } from './commands.ts';
import { NotificationServiceProvider } from './index.ts';
import { backoffSeconds, NotificationSetupError } from './registry.ts';
import { NotificationStore } from './store.ts';
import * as optional from './optional.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const ada = { type: 'member', id: 1 } as const;
const alan = { type: 'member', id: 2 } as const;
const grace = { type: 'member', id: 3 } as const;

let open: TestApp | undefined;

afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function app(...args: Parameters<typeof notificationApp>): Promise<TestApp> {
  open = await notificationApp(...args);

  return open;
}

/** The rows of `notifications`, oldest first. */
async function rows(application: TestApp) {
  const result = await sql<{
    id: string;
    recipient_type: string;
    recipient_id: string;
    type: string;
    data: unknown;
    read_at: string | null;
  }>`select * from notifications order by created_at, id`.execute(application.connections.get());

  return result.rows;
}

/** The delivery proofs. */
async function proofRows(application: TestApp) {
  const result = await sql<{ id: string; delivered_at: string | Date }>`select * from notification_delivery_proofs`.execute(
    application.connections.get(),
  );

  return result.rows;
}

/** A row, a step of the test's own, then a mail. */
class Gated {
  static readonly notification: string = 'shop.gated';
  static readonly schema = v.object({ orderId: v.string() });
  static readonly database = v.object({ orderId: v.string() });

  via() {
    return ['database', 'gate', 'mail'];
  }

  toDatabase(data: { orderId: string }) {
    return { orderId: data.orderId };
  }

  toMail(member: { readonly id: number; readonly name: string; readonly email: string }, data: { orderId: string }) {
    return new ShippedMail(member as never, data.orderId, 'en');
  }
}

/** A mail and no row. */
class MailOnly extends Gated {
  static override readonly notification = 'shop.mail-only';

  override via() {
    return ['mail'];
  }
}

/** Resolves once `check` passes; fails instead of waiting for ever. */
const reached = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 20 });

/** Waits until a statement on the app's database waits for a lock: the second of two runs has reached the first. */
async function blocked(application: TestApp, driver: (typeof drivers)[number]) {
  if (driver === 'sqlite') return; // One connection: the second transaction cannot begin before the first ended.
  const query =
    driver === 'pgsql'
      ? sql<{ n: string | number }>`select count(*) as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`
      : sql<{ n: string | number }>`select count(*) as n from performance_schema.data_lock_waits w
          join performance_schema.threads t on t.thread_id = w.requesting_thread_id where t.processlist_db = database()`;

  await reached(async () => expect(Number((await query.execute(application.connections.get())).rows[0]!.n)).toBeGreaterThan(0));
}

const output = () => {
  const lines: string[] = [];
  const push = (line: string) => void lines.push(line);

  return { lines, output: { line: push, success: push, error: push, warn: push, info: push } as never };
};

// Runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
describe.each(drivers)('notifications on %s', (driver) => {
  it('boots on the driver the app selects, with the notifications table of its default connection', async () => {
    const application = await app(driver);

    expect(application.container.make(Connections).options().driver).toBe(driver);
    expect(await rows(application)).toEqual([]);
  });

  describe('send → marmeon.notification → channels', () => {
    it("queues one encrypted job per recipient, then a worker writes the row and queues the mail in the recipient's language", async () => {
      const application = await app(driver);
      const notifications = application.container.make(Notifications);
      const id = await notifications.send(ada, OrderShipped, { orderId: 'o-1' });

      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      application.queue!.assertDispatched(SendQueuedNotification, {
        notification: 'shop.order-shipped',
        recipient: { type: 'member', id: 1 },
      });
      // On the notification's queue, with its own tries.
      expect(application.queue!.dispatched(SendQueuedNotification)[0]!.queue).toBe('mail');
      expect(await rows(application)).toEqual([]);

      const result = await application.queue!.work();

      expect(result.failed).toBe(0);
      const [row] = await rows(application);

      expect(row).toMatchObject({
        id,
        recipient_type: 'member',
        recipient_id: '1',
        type: 'shop.order-shipped',
        data: { orderId: 'o-1' },
        read_at: null,
      });
      // Ada reads German (her resolver's locale) — whatever language the sender had.
      application.mail.assertQueued(
        ShippedMail,
        (mail, message, options) => message.subject === 'Versandt: o-1' && options.queue === 'mail' && mail.member.id === 1,
      );
    });

    it('sends no mail to whom via() leaves it out — an unverified member gets the row only', async () => {
      const application = await app(driver);

      await application.container.make(Notifications).send(alan, OrderShipped, { orderId: 'o-2' });
      await application.queue!.work();
      expect(await rows(application)).toHaveLength(1);
      application.mail.assertNothingQueued();
    });

    it('sends to several recipients — an id each', async () => {
      const application = await app(driver);
      const ids = await application.container.make(Notifications).send([ada, grace], OrderShipped, { orderId: 'o-3' });

      expect(ids).toHaveLength(2);
      await application.queue!.work();
      expect((await rows(application)).map((row) => row.recipient_id).sort()).toEqual(['1', '3']);
      application.mail.assertQueuedCount(ShippedMail, 2);
      application.mail.assertQueued(ShippedMail, (mail, message) => mail.member.id === 3 && message.subject === 'Shipped: o-3');
    });

    it('keeps only what static database describes — a field toDatabase() adds anyway is not stored', async () => {
      // (A type error where it is sent — the runtime keeps to static database all the same.)
      class Leaky {
        static readonly notification = 'shop.leaky';
        static readonly schema = OrderShipped.schema;
        static readonly database = OrderShipped.database;
        via() {
          return ['database'] as const;
        }

        toDatabase(data: { orderId: string }) {
          return { orderId: data.orderId, secret: 'nope' };
        }
      }
      const application = await app(driver, { notifications: [Leaky] });

      await application.container.make(Notifications).sendNow(ada, Leaky as never, { orderId: 'o-4' } as never);
      expect((await rows(application))[0]!.data).toEqual({ orderId: 'o-4' });
    });

    it('holds a job whose data does not match the schema of this worker (a rolling deploy) — it neither fails nor spends a try', async () => {
      const application = await app(driver);
      const queue = application.container.make(Queue);

      await queue.dispatch(
        SendQueuedNotification as never,
        {
          id: crypto.randomUUID(),
          notification: 'shop.order-shipped',
          recipient: { type: 'member', id: 1 },
          data: { orderId: 'o-7', carrier: 48151623 },
        } as never,
      );
      const result = await application.queue!.work();

      expect(result).toMatchObject({ processed: 1, failed: 0, released: 1 });
      expect(await application.queue!.failed()).toEqual([]);
      expect(await rows(application)).toEqual([]);
    });

    it('holds a job of a notification this worker does not know (renamed, or an older worker in a rolling deploy) instead of failing it', async () => {
      const application = await app(driver);

      await application.container
        .make(Queue)
        .dispatch(
          SendQueuedNotification as never,
          { id: crypto.randomUUID(), notification: 'shop.renamed', recipient: ada, data: {} } as never,
        );
      expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 1 });
    });

    it('holds data the schema rejects until it fails, and shows no value of it in the log or the failed job', async () => {
      const secret = 'secret-value-93';
      const lines: string[] = [];
      const logger: Logger = {
        debug() {},
        info() {},
        warn: (m, c) => void lines.push(`${m} ${JSON.stringify(c ?? {})}`),
        error: (m, c) => void lines.push(`${m} ${JSON.stringify(c ?? {})}`),
        child: () => logger,
      };
      const application = await app(driver, { logger });

      await application.container.make(Queue).dispatch(
        SendQueuedNotification as never,
        {
          id: crypto.randomUUID(),
          notification: 'shop.order-shipped',
          recipient: ada,
          data: { orderId: 1, carrier: secret, extra: { [secret]: 1 } },
        } as never,
      );
      expect(await application.queue!.work()).toMatchObject({ failed: 0, released: 1 });
      application.clock.travel({ hours: 7 });
      expect(await application.queue!.work()).toMatchObject({ failed: 1 });
      const [failed] = await application.queue!.failed();

      expect(failed!.exception).toContain('fields: orderId');
      expect(failed!.exception).not.toContain(secret);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join('\n')).not.toContain(secret);
    });

    it('keeps the value out of the failure of a toDatabase() that static database rejects', async () => {
      const secret = 'secret-value-95';

      class Leaky {
        static readonly notification = 'shop.leaky-row';
        static readonly schema = v.object({ code: v.string() });
        static readonly database = v.object({ code: v.picklist(['ok']) });
        via() {
          return ['database'] as const;
        }

        toDatabase(data: { code: string }) {
          return { code: data.code };
        }
      }
      const lines: string[] = [];
      const logger: Logger = {
        debug() {},
        info() {},
        warn: (m, c) => void lines.push(`${m} ${JSON.stringify(c ?? {})}`),
        error: (m, c) => void lines.push(`${m} ${JSON.stringify(c ?? {})}`),
        child: () => logger,
      };
      const application = await app(driver, { notifications: [Leaky as never], logger });

      await application.container.make(Notifications).send(ada, Leaky as never, { code: secret } as never);
      for (let round = 0; round < 4; round++) {
        await application.queue!.work();
        application.clock.travel({ minutes: 10 });
      }

      const failed = await application.queue!.failed();

      expect(failed).toHaveLength(1);
      expect(failed[0]!.exception).toContain('fields: code');
      expect(failed[0]!.exception).not.toContain(secret);
      expect(lines.join('\n')).not.toContain(secret);
    });

    it('keeps a notification this worker does not know past its tries and their backoff — a rolling deploy outlasts them', async () => {
      const application = await app(driver);

      await application.container
        .make(Queue)
        .dispatch(
          SendQueuedNotification as never,
          { id: crypto.randomUUID(), notification: 'shop.renamed', recipient: ada, data: {} } as never,
        );
      for (let round = 0; round < 6; round++) {
        expect(await application.queue!.work()).toMatchObject({ failed: 0 });
        application.clock.travel({ minutes: 5 });
      }

      expect(await application.queue!.failed()).toEqual([]);
    });

    it('fails a delivery through a channel the app does not have, at once', async () => {
      const application = await app(driver, { notifications: [OrderShipped, Faxed as never] });

      await application.container.make(Notifications).send(ada, Faxed as never, {} as never);
      expect(await application.queue!.work()).toMatchObject({ failed: 1, released: 0 });
      expect((await application.queue!.failed())[0]!.exception).toContain('"fax"');
    });

    it('drops a notification whose recipient is gone (discarded, not failed)', async () => {
      const application = await app(driver);

      await application.container.make(Queue).dispatch(
        SendQueuedNotification as never,
        {
          id: crypto.randomUUID(),
          notification: 'shop.welcome',
          recipient: { type: 'member', id: 99 },
          data: { code: 'x' },
        } as never,
      );
      expect(await application.queue!.work()).toMatchObject({ processed: 1, failed: 0 });
      expect(await rows(application)).toEqual([]);
    });

    it('delivers a notification once, also when its job runs twice (at-least-once): the row says it went through', async () => {
      const application = await app(driver);
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = { id: crypto.randomUUID(), notification: OrderShipped, recipient: ada, data: { orderId: 'o-5' } };

      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered');
      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered-before');
      expect(await rows(application)).toHaveLength(1);
      application.mail.assertQueuedCount(ShippedMail, 1);
    });

    // The database of the app on MySQL has no `jobs` table here: the queue's own suites cover the database queue there.
    it.skipIf(driver === 'mysql')('is queued with the transaction around it — gone after a rollback', async () => {
      const application = await app(driver, { queue: 'database' });
      const connections = application.container.make(Connections);

      await expect(
        connections.transaction(async () => {
          await application.container.make(Notifications).send(ada, Welcome, { code: 'rolled-back' });
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      const { rows: jobs } = await sql<{ id: number }>`select id from jobs`.execute(connections.get());

      expect(jobs).toEqual([]);
    });

    it.skipIf(driver === 'mysql')('keeps the data out of the jobs table in plain text (encrypted)', async () => {
      const application = await app(driver, { queue: 'database' });

      await application.container
        .make(Notifications)
        .send(ada, OrderShipped, { orderId: 'o-plain-text-7', carrier: 'secret-carrier' });
      const { rows: jobs } = await sql<{ payload: string }>`select payload from jobs`.execute(application.connections.get());

      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.payload).not.toContain('o-plain-text-7');
      expect(jobs[0]!.payload).not.toContain('secret-carrier');
    });
  });

  describe('sendNow', () => {
    it('delivers in this process — the row is there when it resolves, the mail is queued (mailer.queue)', async () => {
      const application = await app(driver);
      const id = await application.container.make(Notifications).sendNow(ada, OrderShipped, { orderId: 'o-6' });

      expect((await rows(application))[0]).toMatchObject({ id, data: { orderId: 'o-6' } });
      application.queue!.assertNotDispatched(SendQueuedNotification);
      application.mail.assertQueued(ShippedMail, (_mail, message) => message.subject === 'Versandt: o-6');
    });

    it('is part of the transaction around it: a rollback leaves no row', async () => {
      const application = await app(driver);

      await expect(
        application.connections.transaction(async () => {
          await application.container.make(Notifications).sendNow(alan, OrderShipped, { orderId: 'o-7' });
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect(await rows(application)).toEqual([]);
    });
  });

  describe('checked when sent', () => {
    it('refuses data its schema rejects, a kind of recipient nobody finds, and an unregistered notification', async () => {
      const application = await app(driver, { notifications: [OrderShipped] });
      const notifications = application.container.make(Notifications);

      await expect(notifications.send(ada, OrderShipped, { orderId: 7 } as never)).rejects.toThrow(
        /OrderShipped \(shop.order-shipped\) cannot be sent: its static schema rejects the data \(fields: orderId\)/,
      );
      await expect(
        notifications.send({ type: 'team', id: 'core' }, OrderShipped as never, { orderId: 'x' } as never),
      ).rejects.toThrow(/sent to a "team" recipient, but no module finds those/);
      await expect(notifications.send(ada, Welcome, { code: 'x' })).rejects.toThrow(
        /Welcome is not a registered notification — list it in its module: notifications: \[Welcome\]/,
      );
      application.queue!.assertNothingDispatched();
    });

    it('fails the start for a notification without a name, a name used twice, two resolvers of one kind', async () => {
      const start = (modules: Parameters<typeof createApplication>[0]['modules']) =>
        createApplication(
          {
            root: tempDir('marmeon-notifications-notifications-'),
            discover: false,
            providers: [DatabaseServiceProvider, NotificationServiceProvider],
            modules,
          },
          {
            env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY },
            override: (c) => c.instance(Logger, silent),
          },
        );

      class Nameless {
        static readonly schema = OrderShipped.schema;
        via() {
          return [];
        }
      }
      class Twin extends Welcome {}
      await expect(start([{ name: 'a', notifications: [Nameless as never] }])).rejects.toThrow(NotificationSetupError);
      await expect(start([{ name: 'a', notifications: [Nameless as never] }])).rejects.toThrow('[marmeon:Q6] ');
      await expect(start([{ name: 'a', notifications: [Nameless as never] }])).rejects.toThrow(
        /Nameless \(module a\) needs a stable name: static notification = 'module.what-happened'/,
      );
      await expect(start([{ name: 'a', notifications: [Welcome, Twin] }])).rejects.toThrow(
        /Two notifications are named "shop.welcome": Welcome \(module a\) and Twin \(module a\)/,
      );
      class OtherMembers extends Members {}
      await expect(
        start([
          { name: 'a', recipients: { member: Members } },
          { name: 'b', recipients: { member: OtherMembers } },
        ]),
      ).rejects.toThrow(/Two resolvers find "member" recipients: Members \(module a\) and OtherMembers \(module b\)/);
    });

    it('takes the delay of a notification as a span of 0 to 2147483647 seconds, and fails the start for anything else', async () => {
      const root = tempDir('marmeon-notification-delay-');
      const start = (queue: unknown) => {
        class Delayed extends Welcome {
          static readonly queue = queue as never;
        }

        return createApplication(
          {
            root,
            discover: false,
            providers: [DatabaseServiceProvider, NotificationServiceProvider],
            modules: [{ name: 'a', notifications: [Delayed] }],
          },
          {
            env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY },
            override: (c) => c.instance(Logger, silent),
          },
        );
      };

      await (await start({ delay: 0 })).shutdown();
      await (await start({ delay: { minutes: 5 } })).shutdown();
      await (await start({ delay: 2_147_483_647 })).shutdown();
      const refusal =
        'Delayed (static queue): delay must be seconds ≥ 0 and at most 2147483647 — a number or a duration like { minutes: 5 }.';

      for (const delay of [2_147_483_648, { days: 30_000 }, -1, Number.NaN, Number.POSITIVE_INFINITY, '5m']) {
        await expect(start({ delay }), String(delay)).rejects.toThrow(`[marmeon:Q6] ${refusal}`);
      }
    });

    it('takes the backoff of a notification as seconds or durations, and fails the start for anything else', async () => {
      const start = (queue: unknown) => {
        class Backed extends Welcome {
          static readonly queue = queue as never;
        }

        return createApplication(
          {
            root: tempDir('marmeon-notifications-notifications-'),
            discover: false,
            providers: [DatabaseServiceProvider, NotificationServiceProvider],
            modules: [{ name: 'a', notifications: [Backed] }],
          },
          {
            env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY },
            override: (c) => c.instance(Logger, silent),
          },
        );
      };

      await (await start({ backoff: [5, { minutes: 1 }] })).shutdown();
      await (await start({ backoff: { seconds: 30 } })).shutdown();
      await expect(start({ backoff: '1m' })).rejects.toThrow(
        'backoff must be seconds ≥ 0 and at most 2147483647 — a number, a duration like { minutes: 1 }',
      );
      await expect(start({ backoff: [10, -1] })).rejects.toThrow('[marmeon:Q6] ');
      await expect(start({ backoff: [10, { days: 30_000 }] })).rejects.toThrow(
        'backoff must be seconds ≥ 0 and at most 2147483647 — a number',
      );
      await (await start({ backoff: 2_147_483_647 })).shutdown();
      expect(backoffSeconds([5, { minutes: 1 }])).toEqual([5, 60]);
      expect(backoffSeconds({ seconds: 30 })).toEqual([30]);
    });
  });

  describe('the inbox — always bound to its recipient', () => {
    async function seeded() {
      const application = await app(driver);
      const notifications = application.container.make(Notifications);
      const adas = [
        await notifications.sendNow(ada, Welcome, { code: 'a1' }),
        await notifications.sendNow(ada, Welcome, { code: 'a2' }),
      ];

      application.clock.travel({ seconds: 1 });
      const alans = await notifications.sendNow(alan, Welcome, { code: 'b1' });

      return { application, inbox: application.container.make(Inbox), adas, alans };
    }

    it("counts, lists and marks only the recipient's own notifications", async () => {
      const { inbox, adas, alans } = await seeded();

      expect(await inbox.count(ada)).toBe(2);
      expect(await inbox.count(alan)).toBe(1);
      expect((await inbox.unread(ada)).map((row) => row.id).sort()).toEqual([...adas].sort());
      expect((await inbox.latest(alan)).map((row) => row.id)).toEqual([alans]);
      expect(await inbox.markRead(ada, adas[0]!)).toBe(true);
      expect(await inbox.count(ada)).toBe(1);
      expect((await inbox.latest(ada)).find((row) => row.id === adas[0])!.readAt).not.toBeNull();
    });

    it("does not mark someone else's notification read — false (the controller answers 404), nothing changed (IDOR)", async () => {
      const { application, inbox, alans } = await seeded();

      expect(await inbox.markRead(ada, alans)).toBe(false);
      expect(await inbox.count(alan)).toBe(1);
      expect((await rows(application)).find((row) => row.id === alans)!.read_at).toBeNull();
    });

    it("marks all of one recipient's notifications read — nobody else's", async () => {
      const { inbox } = await seeded();

      expect(await inbox.markAllRead(ada)).toBe(2);
      expect(await inbox.count(ada)).toBe(0);
      expect(await inbox.count(alan)).toBe(1);
      expect(await inbox.markAllRead(ada)).toBe(0);
    });

    it("deletes only the recipient's own notification — someone else's is false (404), nothing changed (IDOR)", async () => {
      const { application, inbox, adas, alans } = await seeded();

      expect(await inbox.delete(ada, alans)).toBe(false);
      expect((await rows(application)).map((row) => row.id)).toContain(alans);
      expect(await inbox.delete(ada, adas[0]!)).toBe(true);
      expect(await inbox.delete(ada, adas[0]!)).toBe(false);
      expect((await inbox.latest(ada)).map((row) => row.id)).toEqual([adas[1]]);
      for (const id of ['1', 'not-a-uuid', "' or 1=1 --", '']) expect(await inbox.delete(ada, id)).toBe(false);
    });

    it("pages through the recipient's own notifications, newest first — by an encrypted cursor", async () => {
      const { application, inbox, adas } = await seeded();
      const notifications = application.container.make(Notifications);

      application.clock.travel({ seconds: 1 });
      const newest = await notifications.sendNow(ada, Welcome, { code: 'a3' });
      const encrypter = application.container.make(Encrypter);
      const first = await inbox.page(ada, { perPage: 2, encrypter });

      expect(first.data.map((row) => row.id)[0]).toBe(newest);
      expect(first.data).toHaveLength(2);
      const second = await inbox.page(ada, { perPage: 2, cursor: first.meta.nextCursor, encrypter });

      expect([...first.data, ...second.data].map((row) => row.id).sort()).toEqual([...adas, newest].sort());
      expect(second.meta.nextCursor).toBeNull();
      // Alan's list is his own; a cursor of Ada's list is no way into it — not even a position: it does not decrypt for his.
      expect((await inbox.page(alan, { encrypter })).data).toHaveLength(1);
      await expect(inbox.page(alan, { perPage: 2, cursor: first.meta.nextCursor, encrypter })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    });

    it("deletes all of a recipient's notifications at once — a deleted account's — and nobody else's", async () => {
      const { inbox, adas } = await seeded();

      expect(await inbox.deleteAll(ada)).toBe(adas.length);
      expect(await inbox.latest(ada)).toEqual([]);
      expect(await inbox.latest(alan)).toHaveLength(1);
      expect(await inbox.deleteAll(ada)).toBe(0);
    });

    it("takes an id that is no notification's for none (no database error on Postgres's uuid column)", async () => {
      const { inbox } = await seeded();

      for (const id of ['1', 'not-a-uuid', "' or 1=1 --", '']) expect(await inbox.markRead(ada, id)).toBe(false);
    });

    it('pages over rows that share one created_at by (created_at, id), newest first — no row twice, none skipped', async () => {
      const application = await app(driver);

      application.clock.freeze();
      const store = application.container.make(NotificationStore);
      const encrypter = application.container.make(Encrypter);
      const ids = Array.from({ length: 7 }, () => crypto.randomUUID());

      for (const id of ids) await store.insert({ id, recipient: ada, type: 'shop.welcome', data: { code: id } });
      const seen: string[] = [];

      for (let cursor: string | null = null, pages = 0; pages < 10; pages++) {
        const page = await store.page(ada, { perPage: 3, cursor, encrypter });

        seen.push(...page.data.map((row) => row.id));
        if (page.meta.nextCursor === null) break;
        cursor = page.meta.nextCursor;
      }

      expect(seen).toEqual([...ids].sort().reverse());
    });

    it('refuses a recipient whose type is no string, before any statement — MySQL would compare it with every kind of recipient', async () => {
      const application = await app(driver);
      const store = application.container.make(NotificationStore);

      await store.insert({ id: crypto.randomUUID(), recipient: ada, type: 'shop.welcome', data: {} });
      const number = { type: 0, id: 1 } as never;
      const refusal = /A recipient's type is a string/;

      await expect(store.count(number)).rejects.toThrow(refusal);
      await expect(store.list(number)).rejects.toThrow(refusal);
      await expect(store.markAllRead(number)).rejects.toThrow(refusal);
      await expect(store.deleteAll(number)).rejects.toThrow(refusal);
      await expect(store.markRead(number, crypto.randomUUID())).rejects.toThrow(refusal);
      await expect(store.delete(number, crypto.randomUUID())).rejects.toThrow(refusal);
      await expect(store.page(number, { encrypter: application.container.make(Encrypter) })).rejects.toThrow(refusal);
      await expect(store.insert({ id: crypto.randomUUID(), recipient: number, type: 'shop.welcome', data: {} })).rejects.toThrow(
        refusal,
      );
      expect(await rows(application)).toHaveLength(1);
    });

    it('stores no second row when one id is delivered twice — the id is the key', async () => {
      const application = await app(driver);
      const store = application.container.make(NotificationStore);
      const id = crypto.randomUUID();

      await store.insert({ id, recipient: ada, type: 'shop.welcome', data: { code: 'first' } });
      expect(await store.exists(id)).toBe(true);
      const error = await store.insert({ id, recipient: ada, type: 'shop.welcome', data: { code: 'second' } }).then(
        () => undefined,
        (failure: unknown) => failure,
      );

      expect(error).toBeDefined();
      expect(isUniqueViolation(error)).toBe(true);
      const stored = await rows(application);

      expect(stored).toHaveLength(1);
      expect(stored[0]!.data).toEqual({ code: 'first' });
    });

    it('keeps a read notification read with its first time', async () => {
      const { application, inbox, adas } = await seeded();

      await inbox.markRead(ada, adas[0]!);
      const first = (await inbox.latest(ada)).find((row) => row.id === adas[0])!.readAt;

      application.clock.travel({ minutes: 5 });
      expect(await inbox.markRead(ada, adas[0]!)).toBe(true);
      expect((await inbox.latest(ada)).find((row) => row.id === adas[0])!.readAt).toBe(first);
    });

    it('reads a row back typed — and a row a deploy changed as nothing', async () => {
      const { application, inbox, adas } = await seeded();
      const [newest] = await inbox.latest(ada);

      expect(notificationData(newest!, Welcome)).toMatchObject({ code: expect.stringMatching(/^a[12]$/) });
      expect(notificationData(newest!, OrderShipped)).toBeUndefined();
      await sql`update notifications set data = ${JSON.stringify({ other: 1 })} where id = ${adas[0]!}`.execute(
        application.connections.get(),
      );
      const changed = (await inbox.latest(ada)).find((row) => row.id === adas[0])!;

      expect(notificationData(changed, Welcome)).toBeUndefined();
    });
  });

  describe('delivery proofs', () => {
    const pendingOf = <T>(notification: T, orderId: string) => ({
      id: crypto.randomUUID(),
      notification: notification as never,
      recipient: ada,
      data: { orderId },
    });

    const removals: [string, (application: TestApp, id: string) => Promise<unknown>][] = [
      ['Inbox.delete', (application, id) => application.container.make(Inbox).delete(ada, id)],
      ['Inbox.deleteAll', (application) => application.container.make(Inbox).deleteAll(ada)],
      [
        'notifications:prune',
        async (application, id) => {
          await application.container.make(Inbox).markRead(ada, id);
          application.clock.travel({ days: 2 });
          const command = new PruneNotificationsCommand(application.container.make(NotificationStore), application.clock);

          return command.handle({ args: [], options: { days: '1' }, output: output().output } as never);
        },
      ],
    ];

    it.each(removals)('does not deliver a repeated job after its row is gone through %s', async (_label, remove) => {
      const application = await app(driver);
      const id = await application.container.make(Notifications).send(ada, OrderShipped, { orderId: 'p-1' });

      expect(await application.queue!.work()).toMatchObject({ processed: 1, failed: 0 });
      await remove(application, id);
      expect(await rows(application)).toEqual([]);

      await application.container
        .make(Queue)
        .dispatch(
          SendQueuedNotification as never,
          { id, notification: 'shop.order-shipped', recipient: ada, data: { orderId: 'p-1' } } as never,
        );
      expect(await application.queue!.work()).toMatchObject({ processed: 1, failed: 0, released: 0 });
      expect(await rows(application)).toEqual([]);
      application.mail.assertQueuedCount(ShippedMail, 1);
    });

    /** Two runs of one id at once: the first stops between its row and its mail until the second waits for it. */
    async function race(fail: boolean) {
      const application = await app(driver, { notifications: [Gated as never] });
      const gate = Promise.withResolvers<void>();
      let runs = 0;

      application.container.make(NotificationChannels).add('gate', () => ({
        deliver: async () => {
          if (++runs > 1) return;
          await gate.promise;
          if (fail) throw new Error('the first run fails');
        },
      }));
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = pendingOf(Gated, 'p-2');
      const run = () => deliverer.deliver(application.container.createScope(), pending);
      const first = Promise.allSettled([run()]);
      let second: typeof first | undefined;

      try {
        await reached(() => expect(runs).toBe(1));
        second = Promise.allSettled([run()]);
        await blocked(application, driver);
      } finally {
        gate.resolve();
      }

      return { application, results: [(await first)[0]!, (await second!)[0]!] };
    }

    it('delivers once when two runs of one id overlap: the second waits and stops', async () => {
      const { application, results } = await race(false);

      expect(results).toEqual([
        { status: 'fulfilled', value: 'delivered' },
        { status: 'fulfilled', value: 'delivered-before' },
      ]);
      expect(await rows(application)).toHaveLength(1);
      expect(await proofRows(application)).toHaveLength(1);
      application.mail.assertQueuedCount(ShippedMail, 1);
    });

    it('lets the waiting run deliver when the first one fails and rolls back', async () => {
      const { application, results } = await race(true);

      expect(results).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ message: 'the first run fails' }) },
        { status: 'fulfilled', value: 'delivered' },
      ]);
      expect(await rows(application)).toHaveLength(1);
      expect(await proofRows(application)).toHaveLength(1);
      application.mail.assertQueuedCount(ShippedMail, 1);
    });

    it('leaves neither row nor proof when a later channel throws — the next run delivers', async () => {
      const application = await app(driver, { notifications: [Gated as never] });
      let runs = 0;

      application.container.make(NotificationChannels).add('gate', () => ({
        deliver: async () => {
          if (++runs === 1) throw new Error('channel down');
        },
      }));
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = pendingOf(Gated, 'p-3');

      await expect(deliverer.deliver(application.container.createScope(), pending)).rejects.toThrow('channel down');
      expect(await rows(application)).toEqual([]);
      expect(await proofRows(application)).toEqual([]);
      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered');
      expect(await rows(application)).toHaveLength(1);
      expect(await proofRows(application)).toHaveLength(1);
    });

    it('rolls the proof back with the transaction around sendNow', async () => {
      const application = await app(driver);
      let inside = 0;

      await expect(
        application.connections.transaction(async () => {
          await application.container.make(Notifications).sendNow(alan, Welcome, { code: 'x' });
          inside = (await proofRows(application)).length;
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect(inside).toBe(1);
      expect(await rows(application)).toEqual([]);
      expect(await proofRows(application)).toEqual([]);
    });

    it('gives a row without a proof (stored before the table) its proof when a run finds it', async () => {
      const application = await app(driver);
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = pendingOf(OrderShipped, 'p-5');

      await application.container
        .make(NotificationStore)
        .insert({ id: pending.id, recipient: ada, type: 'shop.order-shipped', data: { orderId: 'p-5' } });
      expect(await proofRows(application)).toEqual([]);
      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered-before');
      expect(await proofRows(application)).toHaveLength(1);
      expect(await application.container.make(Inbox).delete(ada, pending.id)).toBe(true);
      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered-before');
      expect(await rows(application)).toEqual([]);
      application.mail.assertNothingQueued();
    });

    it('delivers without the proofs table as before, and never names it in a statement', async () => {
      const application = await app(driver, { proofs: false });
      const statements: string[] = [];
      const off = channels.subscribe(application, 'db.query', { start: (message) => void statements.push(message.sql) });
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = pendingOf(OrderShipped, 'p-6');
      const run = () => deliverer.deliver(application.container.createScope(), pending);

      try {
        expect(await run()).toBe('delivered');
        expect(await run()).toBe('delivered-before');
        await application.container.make(Inbox).delete(ada, pending.id);
        expect(await run()).toBe('delivered');
        application.mail.assertQueuedCount(ShippedMail, 2);
        await application.container.make(Inbox).delete(ada, pending.id);
        await application.connections.transaction(async () => {
          expect(await run()).toBe('delivered');
          await application.container
            .make(NotificationStore)
            .insert({ id: crypto.randomUUID(), recipient: ada, type: 'shop.welcome', data: { code: 'later' } });
        });
      } finally {
        off();
      }

      expect(await rows(application)).toHaveLength(2);
      expect(statements.filter((statement) => statement.includes('notifications')).length).toBeGreaterThan(0);
      expect(statements.filter((statement) => statement.includes('notification_delivery_proofs'))).toEqual([]);
    });

    it('writes proofs once the migration ran, without a restart', async () => {
      const application = await app(driver, { proofs: false });
      const deliverer = application.container.make(NotificationDeliverer);

      expect(await deliverer.deliver(application.container.createScope(), pendingOf(OrderShipped, 'p-7'))).toBe('delivered');
      const { default: migration } = (await import(NOTIFICATION_PROOFS_MIGRATION.href)) as { default: Migration };

      await runMigration(application.connections, migration);
      const pending = pendingOf(OrderShipped, 'p-7b');

      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered');
      expect((await proofRows(application)).map((row) => row.id)).toEqual([pending.id]);
    });

    it('writes no proof without the database channel — a repeated run sends again', async () => {
      const application = await app(driver, { notifications: [MailOnly as never] });
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = pendingOf(MailOnly, 'p-8');

      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered');
      expect(await deliverer.deliver(application.container.createScope(), pending)).toBe('delivered');
      application.mail.assertQueuedCount(ShippedMail, 2);
      expect(await proofRows(application)).toEqual([]);
    });

    // Not on MySQL: a schema change commits the transaction there, so none can hold one.
    it.skipIf(driver === 'mysql')('still stops a repeat while a transaction of this process holds a schema change', async () => {
      const application = await app(driver);
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = pendingOf(OrderShipped, 'p-10');
      const run = () => deliverer.deliver(application.container.createScope(), pending);

      expect(await run()).toBe('delivered');
      await application.container.make(Inbox).delete(ada, pending.id);
      const repeated = await application.connections.transaction(async () => {
        // The connection's schema metadata is not fresh until this transaction ends.
        await sql`create temporary table marmeon_test_hold (id integer)`.execute(application.connections.get());
        expect(application.connections.metadata('default').fresh).toBe(false);
        const outcome = await run();

        await sql`drop table marmeon_test_hold`.execute(application.connections.get());

        return outcome;
      });

      expect(repeated).toBe('delivered-before');
      expect(await rows(application)).toEqual([]);
      application.mail.assertQueuedCount(ShippedMail, 1);
    });

    it("claims the id in the first statement of the delivery's transaction", async () => {
      const application = await app(driver);
      const deliverer = application.container.make(NotificationDeliverer);
      const deliver = (orderId: string) =>
        deliverer.deliver(application.container.createScope(), pendingOf(OrderShipped, orderId));

      // The first delivery reads the schema and, on MySQL, checks the tables' shape.
      await deliver('p-11');
      const statements: string[] = [];
      const off = channels.subscribe(application, 'db.query', { start: (message) => void statements.push(message.sql) });

      try {
        expect(await deliver('p-11b')).toBe('delivered');
      } finally {
        off();
      }

      expect(statements.filter((statement) => !/^(begin|start transaction)/i.test(statement))[0]).toMatch(
        /^insert into [`"]notification_delivery_proofs[`"]/,
      );
    });

    it('writes no proof for an id that is no UUID', async () => {
      const application = await app(driver);
      const pending = { ...pendingOf(OrderShipped, 'p-12'), id: 'not-a-uuid' };
      const run = application.container.make(NotificationDeliverer).deliver(application.container.createScope(), pending);

      // Postgres' `uuid` column takes no such id; the others keep it as text.
      if (driver === 'pgsql') await expect(run).rejects.toThrow(/invalid input syntax for type uuid: "not-a-uuid"/);
      else expect(await run).toBe('delivered');
      expect((await rows(application)).map((row) => row.id)).toEqual(driver === 'pgsql' ? [] : ['not-a-uuid']);
      expect(await proofRows(application)).toEqual([]);
    });

    it('keeps the id and the time in a proof, and nothing else', async () => {
      const application = await app(driver);

      application.clock.freeze();
      const id = await application.container.make(Notifications).sendNow(ada, OrderShipped, { orderId: 'p-9' });
      const [proof, ...others] = await proofRows(application);

      expect(others).toEqual([]);
      expect(Object.keys(proof!).sort()).toEqual(['delivered_at', 'id']);
      expect(proof!.id).toBe(id);
      expect(new Date(proof!.delivered_at).getTime()).toBe(application.clock.now());
    });
  });

  describe('notifications:prune', () => {
    it('deletes read notifications older than --days, keeps recent and unread ones — unread too only with --unread-days', async () => {
      const application = await app(driver);
      const notifications = application.container.make(Notifications);
      const inbox = application.container.make(Inbox);
      const oldRead = await notifications.sendNow(ada, Welcome, { code: 'old-read' });
      const oldUnread = await notifications.sendNow(ada, Welcome, { code: 'old-unread' });
      const lateRead = await notifications.sendNow(ada, Welcome, { code: 'old, read late' });

      await inbox.markRead(ada, oldRead);
      application.clock.travel({ days: 20 });
      const recentRead = await notifications.sendNow(ada, Welcome, { code: 'recent-read' });

      await inbox.markRead(ada, recentRead);
      await inbox.markRead(ada, lateRead); // came 40 days before the prune, read 20 days before it: stays
      application.clock.travel({ days: 20 });
      const unread = await notifications.sendNow(alan, Welcome, { code: 'unread' });

      const command = new PruneNotificationsCommand(application.container.make(NotificationStore), application.clock);
      const first = output();

      expect(await command.handle({ args: [], options: { days: '30' }, output: first.output } as never)).toBe(0);
      expect(first.lines).toEqual(['Pruned 1 notification and 3 delivery proofs.']);
      expect((await rows(application)).map((row) => row.id).sort()).toEqual([oldUnread, lateRead, recentRead, unread].sort());

      const second = output();

      expect(
        await command.handle({ args: [], options: { days: '30', 'unread-days': '30' }, output: second.output } as never),
      ).toBe(0);
      expect((await rows(application)).map((row) => row.id).sort()).toEqual([lateRead, recentRead, unread].sort());
      await expect(command.handle({ args: [], options: { days: 'x' }, output: output().output } as never)).rejects.toMatchObject({
        name: 'CommandArgumentsError',
      });
      await expect(
        command.handle({ args: [], options: { 'unread-days': 'x' }, output: output().output } as never),
      ).rejects.toMatchObject({ name: 'CommandArgumentsError' });
      // A blank value is not 0 days: it would delete every read (or unread) notification.
      for (const blank of ['', '  ']) {
        await expect(
          command.handle({ args: [], options: { days: blank }, output: output().output } as never),
        ).rejects.toMatchObject({
          name: 'CommandArgumentsError',
          message: expect.stringContaining('--days must be a number ≥ 0'),
        });
        await expect(
          command.handle({ args: [], options: { 'unread-days': blank }, output: output().output } as never),
        ).rejects.toMatchObject({
          name: 'CommandArgumentsError',
          message: expect.stringContaining('--unread-days must be a number ≥ 0'),
        });
      }

      expect((await rows(application)).map((row) => row.id).sort()).toEqual([lateRead, recentRead, unread].sort());
    });

    const prune = async (application: TestApp, options: Record<string, string> = {}) => {
      const command = new PruneNotificationsCommand(application.container.make(NotificationStore), application.clock);
      const out = output();

      expect(await command.handle({ args: [], options, output: out.output } as never)).toBe(0);

      return out.lines;
    };

    it('deletes proofs older than --delivery-days (30) — --days and --unread-days never touch them', async () => {
      const application = await app(driver);
      const notifications = application.container.make(Notifications);
      const old = await notifications.sendNow(ada, Welcome, { code: 'old' });

      application.clock.travel({ days: 15 });
      const young = await notifications.sendNow(ada, Welcome, { code: 'young' });
      const ids = async () => (await proofRows(application)).map((row) => row.id).sort();

      application.clock.travel({ days: 14 });
      expect(await prune(application, { days: '0', 'unread-days': '0' })).toEqual([
        'Pruned 2 notifications and 0 delivery proofs.',
      ]);
      expect(await ids()).toEqual([old, young].sort());
      application.clock.travel({ days: 2 });
      expect(await prune(application, { 'delivery-days': '60' })).toEqual(['Pruned 0 notifications and 0 delivery proofs.']);
      expect(await ids()).toEqual([old, young].sort());
      expect(await prune(application)).toEqual(['Pruned 0 notifications and 1 delivery proof.']);
      expect(await ids()).toEqual([young]);
    });

    it('refuses a --delivery-days that is no number, before it deletes anything', async () => {
      const application = await app(driver);
      const id = await application.container.make(Notifications).sendNow(ada, Welcome, { code: 'x' });

      application.clock.travel({ days: 40 });
      for (const value of ['', '  ', 'x', '-1']) {
        await expect(prune(application, { days: '0', 'unread-days': '0', 'delivery-days': value })).rejects.toMatchObject({
          name: 'CommandArgumentsError',
          message: expect.stringContaining('--delivery-days must be a number ≥ 0'),
        });
      }

      expect((await rows(application)).map((row) => row.id)).toEqual([id]);
      expect(await proofRows(application)).toHaveLength(1);
    });

    it('keeps everything for an age no database can store, and does not fail halfway', async () => {
      const application = await app(driver);

      await application.container.make(Notifications).sendNow(ada, Welcome, { code: 'x' });
      application.clock.travel({ days: 40 });
      for (const value of ['999999', '1000000000']) {
        expect(await prune(application, { days: value, 'unread-days': value, 'delivery-days': value })).toEqual([
          'Pruned 0 notifications and 0 delivery proofs.',
        ]);
      }

      expect(await rows(application)).toHaveLength(1);
      expect(await proofRows(application)).toHaveLength(1);
    });

    it('stops a repeat on day 29 after the row is pruned, and not once the proof is', async () => {
      const application = await app(driver);
      const deliverer = application.container.make(NotificationDeliverer);
      const pending = { id: crypto.randomUUID(), notification: OrderShipped, recipient: ada, data: { orderId: 'p-13' } };
      const run = () => deliverer.deliver(application.container.createScope(), pending);

      expect(await run()).toBe('delivered');
      await application.container.make(Inbox).markRead(ada, pending.id);
      application.clock.travel({ days: 29 });
      expect(await prune(application, { days: '0' })).toEqual(['Pruned 1 notification and 0 delivery proofs.']);
      expect(await run()).toBe('delivered-before');
      application.mail.assertQueuedCount(ShippedMail, 1);
      application.clock.travel({ days: 2 });
      expect(await prune(application)).toEqual(['Pruned 0 notifications and 1 delivery proof.']);
      expect(await run()).toBe('delivered');
      application.mail.assertQueuedCount(ShippedMail, 2);
    });

    it('prunes the notifications alone without the proofs table', async () => {
      const application = await app(driver, { proofs: false });

      await application.container.make(Notifications).sendNow(ada, Welcome, { code: 'x' });
      application.clock.travel({ days: 40 });
      expect(await prune(application, { 'unread-days': '30' })).toEqual(['Pruned 1 notification.']);
    });
  });
});

describe('importOptional', () => {
  const notFound = (name: string, from = '/app/dist/fake.js') =>
    Object.assign(new Error(`Cannot find package '${name}' imported from ${from}`), { code: 'ERR_MODULE_NOT_FOUND' });

  it('is undefined only when the queue package itself is not installed', async () => {
    const absent = (specifier: string) => {
      throw notFound(specifier);
    };

    expect(
      await optional.importOptional(() => Promise.reject(notFound(optional.QUEUE_PACKAGE)), optional.QUEUE_PACKAGE, absent),
    ).toBeUndefined();
  });

  it('rethrows a module missing inside an installed package, and any other failure', async () => {
    const inside = notFound('left-pad', '/app/node_modules/@marmeon/queue/dist/runner.js');

    // The real resolver: @marmeon/queue is installed here, so a missing dependency of its own is not "the queue is absent".
    await expect(optional.importOptional(() => Promise.reject(inside), optional.QUEUE_PACKAGE)).rejects.toBe(inside);
    await expect(optional.importQueueInternal()).resolves.toHaveProperty('delaySeconds');
    await expect(optional.importOptional(() => Promise.reject(new Error('boom')), optional.QUEUE_PACKAGE)).rejects.toThrow(
      'boom',
    );
  });

  it('rethrows when the resolver fails for another reason than a missing package', async () => {
    const original = notFound('left-pad');
    const odd = () => {
      throw Object.assign(new Error('not exported'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    };

    await expect(optional.importOptional(() => Promise.reject(original), optional.QUEUE_PACKAGE, odd)).rejects.toBe(original);
  });

  it.each([['importQueueInternal', optional.importQueueInternal]])(
    '%s looks for the queue package, and nothing else, when its import fails',
    async (_name, find) => {
      const asked: string[] = [];
      const resolve = (specifier: string) => {
        asked.push(specifier);
        throw notFound(specifier);
      };

      expect(await find(() => Promise.reject(notFound(optional.QUEUE_PACKAGE)) as never, resolve)).toBeUndefined();
      expect(asked).toEqual(['@marmeon/queue']);
    },
  );
});

describe('NotificationFake', () => {
  it('records sends after checking them as for real — and delivers them on demand', async () => {
    const application = await app('sqlite');
    const fake = new NotificationFake(application.container);

    application.container.instance(Notifications, fake);
    const notifications = application.container.make(Notifications);

    await notifications.send(ada, OrderShipped, { orderId: 'o-8' });
    await notifications.sendNow(alan, Welcome, { code: 'w' });
    fake.assertSent(ada, OrderShipped).assertSent(ada, OrderShipped, { orderId: 'o-8' }).assertSentTimes(ada, OrderShipped, 1);
    fake.assertNotSent(alan, OrderShipped).assertNotSent(ada, OrderShipped, { orderId: 'other' });
    expect(fake.sent(Welcome, alan)[0]).toMatchObject({ now: true, data: { code: 'w' } });
    expect(() => fake.assertSent(grace, OrderShipped)).toThrow(
      /Expected OrderShipped to be sent to member 3\. Sent: OrderShipped to member 1; Welcome to member 2\./,
    );
    expect(() => fake.assertNothingSent()).toThrow();
    await expect(notifications.send(ada, OrderShipped, { orderId: 1 } as never)).rejects.toThrow(/static schema rejects/);
    expect(await rows(application)).toEqual([]);

    expect((await fake.deliver()).map((entry) => entry.outcome)).toEqual(['delivered', 'delivered']);
    expect(await rows(application)).toHaveLength(2);
    expect(await fake.deliver()).toEqual([]);
  });

  it.each([
    ['above the longest wait', 2_147_483_648, 'A delay must be seconds from 0 to 2147483647 (or a duration), not'],
    ['of 30000 days', { days: 30_000 }, 'A delay must be seconds from 0 to 2147483647 (or a duration), not'],
    ['negative', -1, 'A delay must be seconds from 0 to 2147483647 (or a duration), not'],
    ['not a number', Number.NaN, 'Not a span of time: NaN'],
  ])('refuses a send whose delay is %s, as the real queue does, and records nothing', async (_label, delay, message) => {
    const application = await app('sqlite');
    const fake = new NotificationFake(application.container);

    await expect(fake.send(ada, OrderShipped, { orderId: 'o-9' }, { delay })).rejects.toThrow(message);
    fake.assertNothingSent();
    await fake.send(ada, OrderShipped, { orderId: 'o-9' }, { delay: 2_147_483_647 });
    await fake.send(ada, OrderShipped, { orderId: 'o-9' }, { delay: { minutes: 5 } });
    fake.assertSentTimes(ada, OrderShipped, 2);
  });

  it("takes a delay of null like the real sender: it falls back to the notification's own", async () => {
    const application = await app('sqlite');
    const fake = new NotificationFake(application.container);

    await fake.send(ada, OrderShipped, { orderId: 'o-9' }, { delay: null as never });
    fake.assertSentTimes(ada, OrderShipped, 1);
  });

  it('takes any delay where @marmeon/queue is not installed: there is no queue to refuse it', async () => {
    const application = await app('sqlite');
    const absent = vi.spyOn(optional, 'importQueueInternal').mockResolvedValue(undefined);
    const fake = new NotificationFake(application.container);

    await fake.send(ada, OrderShipped, { orderId: 'o-9' }, { delay: -1 });
    fake.assertSentTimes(ada, OrderShipped, 1);
    expect(absent).toHaveBeenCalledOnce();
    absent.mockRestore();
  });

  it('records a send inside a transaction with its commit — nothing after a rollback', async () => {
    const application = await app('sqlite');
    const fake = new NotificationFake(application.container);

    await expect(
      application.connections.transaction(async () => {
        await fake.send(ada, Welcome, { code: 'x' });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    fake.assertNothingSent();
  });
});

describe('without a queue in the app', () => {
  it('says what send() needs (sendNow does not need it)', async () => {
    const application = await createApplication(
      {
        root: tempDir('marmeon-notifications-notifications-'),
        discover: false,
        providers: [DatabaseServiceProvider, NotificationServiceProvider],
        modules: [{ name: 'shop', notifications: [Welcome], recipients: { member: Members } }],
      },
      { env: { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' }, override: (c) => c.instance(Logger, silent) },
    );

    try {
      await expect(application.container.make(Notifications).send(ada, Welcome, { code: 'x' })).rejects.toThrow(
        /needs @marmeon\/queue/,
      );
    } finally {
      await application.shutdown();
    }
  });
});

describe('a delay on the sync queue connection', () => {
  const delayed = (name: string, seconds: number) =>
    class {
      static readonly notification = name;
      static readonly schema = v.object({ code: v.string() });
      static readonly database = v.object({ code: v.string() });
      static readonly queue = { connection: 'sync', delay: seconds };
      via() {
        return ['database'] as const;
      }

      toDatabase(data: { code: string }) {
        return { code: data.code };
      }
    };
  const First = delayed('shop.first-delayed', 30);
  const Second = delayed('shop.second-delayed', 60);

  it('warns once per notification, names it, and still delivers every one', async () => {
    const warned: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      error() {},
      warn: (message) => void warned.push(message),
      child: () => logger,
    };
    const application = await app(drivers[0]!, { queue: 'database', logger, notifications: [First, Second] as never });
    const notifications = application.container.make(Notifications);

    await notifications.send(ada, First as never, { code: 'a' } as never);
    await notifications.send(alan, First as never, { code: 'b' } as never);
    await notifications.send(ada, Second as never, { code: 'c' } as never);
    await notifications.send(alan, Second as never, { code: 'd' } as never);
    expect((await rows(application)).map((row) => (row.data as { code: string }).code).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(warned).toHaveLength(2);
    expect(warned[0]).toContain('shop.first-delayed');
    expect(warned[0]).toContain('30s');
    expect(warned[1]).toContain('shop.second-delayed');
    expect(warned[1]).toContain('60s');
  });
});

describe('the payload of marmeon.notification as the queue keeps it', () => {
  it('reads every fixture of the format', async () => {
    const directory = new URL('./__fixtures__/formats/queued-notification/', import.meta.url);
    const names = readdirSync(directory);

    expect(names).toContain('v1.json');
    for (const name of names) {
      const result = await SendQueuedNotification.schema['~standard'].validate(
        JSON.parse(readFileSync(new URL(name, directory), 'utf8')),
      );

      expect(result.issues, name).toBeUndefined();
    }
  });
});

describe('what an app without the queue, the database or the mail package is told', () => {
  const env = { DB_MANAGED: 'false', DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:', APP_KEY: KEY };
  const start = (
    providers: Parameters<typeof createApplication>[0]['providers'],
    modules: Parameters<typeof createApplication>[0]['modules'] = [],
  ) =>
    createApplication(
      { root: tempDir('marmeon-notifications-notifications-'), discover: false, providers, modules },
      { env, override: (c) => c.instance(Logger, silent) },
    );

  it('names the provider to add when there is no database', async () => {
    await expect(start([NotificationServiceProvider])).rejects.toThrow(
      '[marmeon:Q6] Notifications keep their rows in the database — register the DatabaseServiceProvider of @marmeon/database (add it to the app: marmeon add database).',
    );
  });

  it('says how to add the queue when send() has none, and the mail package when a channel names mail', async () => {
    class Mailed {
      static readonly notification = 'shop.mailed';
      static readonly schema = Faxed.schema;
      via() {
        return ['mail'];
      }
    }
    await using application = await start(
      [DatabaseServiceProvider, NotificationServiceProvider],
      [{ name: 'a', recipients: { member: Members }, notifications: [Mailed as never] }],
    );
    const notifications = application.container.make(Notifications);

    await expect(notifications.send(ada, Mailed as never, {} as never)).rejects.toThrow(
      '[marmeon:Q6] notifications.send() queues the delivery and needs @marmeon/queue (add it to the app: marmeon add queue; if the app does not boot yet: pnpm add -E @marmeon/queue@<version of your app>) — or deliver now: notifications.sendNow().',
    );
    await expect(notifications.sendNow(ada, Mailed as never, {} as never)).rejects.toThrow(
      "(the mail channel needs @marmeon/mail in the app: marmeon add mail, or add MailServiceProvider to the app's providers)",
    );
    expect(() => application.container.make(NotificationChannels).make('mail', application.container)).toThrow(
      "(the mail channel needs @marmeon/mail in the app: marmeon add mail, or add MailServiceProvider to the app's providers)",
    );
  });
});
