import { createApplication, Logger } from '@marmeon/core';
import { channels } from '@marmeon/core/diagnostics';
import { Connections, DatabaseServiceProvider, type Migration } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { EncryptionServiceProvider } from '@marmeon/encryption';
import { Mailer, MailServiceProvider, type Mailable } from '@marmeon/mail';
import { Queue, QueueServiceProvider } from '@marmeon/queue';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { KEY, Members, silent } from './__fixtures__/app.ts';
import { NOTIFICATIONS_MIGRATION } from './commands.ts';
import { NotificationServiceProvider } from './index.ts';
import { Notifications } from './notifications.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const SECRET = 'payload-secret-77';

const thrown: Error[] = [];

/** Set: what the mail and the notification throw instead of an error of their own. */
let forced: Error | undefined;

function raise(): never {
  if (forced) throw forced;
  const error = Object.assign(new Error(`bad token ${SECRET}`), {
    issues: [{ message: `got ${SECRET}`, path: [{ key: 'token' }] }],
  });

  thrown.push(error);
  throw error;
}

class BadMail implements Mailable {
  envelope() {
    return { to: 'ada@example.com', subject: 'Hello' };
  }

  content(): never {
    return raise();
  }
}

class BadNotification {
  static readonly notification = 'shop.bad';
  static readonly schema = v.object({});
  static readonly database = v.object({});

  via() {
    return ['database'] as const;
  }

  toDatabase(): never {
    return raise();
  }
}

async function send(mailer: Mailer, notifications: Notifications): Promise<void> {
  await mailer.send(new BadMail()).catch(() => {});
  await notifications.sendNow({ type: 'member', id: 1 }, BadNotification as never, {} as never).catch(() => {});
}

class SendingJob {
  static readonly job = 'test.sending';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  static readonly inject = [Mailer, Notifications];
  readonly #mailer: Mailer;
  readonly #notifications: Notifications;
  constructor(mailer: Mailer, notifications: Notifications) {
    this.#mailer = mailer;
    this.#notifications = notifications;
  }

  async handle(): Promise<void> {
    await send(this.#mailer, this.#notifications);
  }
}

class EncryptedRaisingJob {
  static readonly job = 'test.raising';
  static readonly schema = v.object({});
  static readonly encrypted = true;
  handle(): never {
    return raise();
  }
}

/** A plain job whose mail and notification fail with the error of an encrypted `sync` job. */
class PlainSendingJob {
  static readonly job = 'test.plain-sending';
  static readonly schema = v.object({});
  static readonly inject = [Queue, Mailer, Notifications];
  readonly #queue: Queue;
  readonly #mailer: Mailer;
  readonly #notifications: Notifications;
  constructor(queue: Queue, mailer: Mailer, notifications: Notifications) {
    this.#queue = queue;
    this.#mailer = mailer;
    this.#notifications = notifications;
  }

  async handle(): Promise<void> {
    forced = await this.#queue.dispatch(EncryptedRaisingJob, {}).then(
      () => undefined,
      (error: Error) => error,
    );
    await send(this.#mailer, this.#notifications);
  }
}

describe('mail.send and notification.send inside an encrypted job', () => {
  it('carry a reduced error there and in a plain job, and the original outside a job', async () => {
    await using application = await createApplication(
      {
        root: tempDir('marmeon-notifications-shown-'),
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
            jobs: [SendingJob, EncryptedRaisingJob, PlainSendingJob],
            notifications: [BadNotification as never],
            recipients: { member: Members },
          },
        ],
      },
      {
        env: {
          DB_MANAGED: 'false',
          DB_DRIVER: 'sqlite',
          DB_DATABASE: ':memory:',
          APP_KEY: KEY,
          NODE_ENV: 'test',
          QUEUE_DRIVER: 'sync',
          MAIL_DRIVER: 'array',
        },
        override: (container) => void container.instance(Logger, silent),
      },
    );

    await runMigration(
      application.container.make(Connections),
      ((await import(NOTIFICATIONS_MIGRATION.href)) as { default: Migration }).default,
    );
    const errors: { channel: string; error: unknown }[] = [];

    for (const channel of ['mail.send', 'notification.send'] as const)
      channels.subscribe(application, channel as 'mail.send', {
        error: (message) => void errors.push({ channel, error: message.error }),
      });

    await application.container.make(Queue).dispatch(SendingJob, {});
    expect(errors.map((entry) => entry.channel)).toEqual(['mail.send', 'notification.send']);
    for (const { error } of errors) {
      expect((error as Error).message).toContain('fields: token');
      expect(`${(error as Error).message} ${(error as Error).stack}`).not.toContain(SECRET);
    }

    errors.length = 0;
    await application.container.make(Queue).dispatch(PlainSendingJob, {});
    forced = undefined;
    expect(errors).toHaveLength(2);

    for (const { error } of errors) {
      expect((error as Error).message).toContain('fields: token');
      expect(`${(error as Error).message} ${(error as Error).stack}`).not.toContain(SECRET);
    }

    errors.length = 0;
    thrown.length = 0;
    await send(application.container.make(Mailer), application.container.make(Notifications));
    expect(errors.map((entry) => entry.error)).toEqual(thrown);
    expect(errors[0]!.error).toBe(thrown[0]);
  });
});
