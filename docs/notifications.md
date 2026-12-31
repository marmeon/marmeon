# Notifications

## Introduction

A notification tells a user that something happened: a sign-in from a new browser, a note shared with them. It may reach them
by mail, in a list inside the app, live in their open tabs, and in a chat channel of your team. `@marmeon/notifications` makes each notification a class: a
stable name, the schema of its data, the channels it takes and what it says on each. You send it to a recipient as data, a kind
and an id, and a worker delivers it.

A new app has the package and the tables its database channel writes. Otherwise add them with [`marmeon add`](packages.md#introduction),
which copies the tables' migrations too and so boots the app: the `.env` must be valid.

```sh
pnpm marmeon add notifications
pnpm marmeon migrate
```

Where [`marmeon add`](packages.md#packages-you-add) refuses (yarn, bun, a workspace and the other cases listed there), run `pnpm add -E @marmeon/notifications@<version of your app>`, then
`marmeon discover` and `pnpm marmeon make:notifications-table` before `migrate`.

A notification that tells a user about every sign-in with a password. Its mail class, `NewSignInMail`, and `describeBrowser()`,
which names the browser of a user agent, are the app's own files:

```ts title="modules/auth/notifications/NewSignInNotification.ts"
import type { Translator } from '@marmeon/i18n';
import type { DatabaseInput, Notification, NotificationData } from '@marmeon/notifications';
import { rules as r } from '@marmeon/validation';
import { AppConfig } from '../../../config/app.ts';
import { NewSignInMail } from '../mail/NewSignInMail.ts';
import type { User } from '../users.ts';
import { describeBrowser } from './browser.ts';

export class NewSignInNotification implements Notification<'user'> {
  static readonly notification = 'auth.new-sign-in';
  static readonly schema = r.object({ at: r.isoTimestamp(), ip: r.string().nullable(), agent: r.string().nullable() });
  static readonly database = r.object({ at: r.string(), ip: r.string().nullable(), browser: r.string().nullable() });
  static readonly queue = { queue: 'mail' };

  readonly #app: AppConfig;

  constructor(app: AppConfig) {
    this.#app = app;
  }

  via(user: User) {
    return user.email_verified_at !== null ? (['database', 'live', 'mail'] as const) : (['database', 'live'] as const);
  }

  toDatabase(data: NotificationData<typeof NewSignInNotification>): DatabaseInput<typeof NewSignInNotification> {
    return { at: data.at, ip: data.ip, browser: describeBrowser(data.agent) };
  }

  toMail(user: User, data: NotificationData<typeof NewSignInNotification>, t: Translator) {
    const url = new URL('/settings/security', this.#app.url).href;
    return new NewSignInMail(user, { at: data.at, ip: data.ip, browser: describeBrowser(data.agent) }, url, t);
  }
}
```

Every user gets it in the app's list and live in their open tabs. The mail goes only to a confirmed address, since an
unconfirmed one may not even be the user's. Sending it takes the recipient, the class and the data:

```ts
await this.#notifications.send({ type: 'user', id: user.id }, NewSignInNotification, { at, ip, agent });
```

## Defining notifications

`make:notification` writes a notification class into a module and adds it to the module's `notifications` (`--no-register` prints the lines instead):

```sh
pnpm marmeon make:notification NoteShared --module=notes
```

This one tells a user that a note was shared with them. The data is the note's id:

```ts title="modules/notes/notifications/NoteSharedNotification.ts"
import type { DatabaseInput, Notification, NotificationData } from '@marmeon/notifications';
import { rules as r } from '@marmeon/validation';

export class NoteSharedNotification implements Notification<'user'> {
  static readonly notification = 'notes.note-shared';
  static readonly schema = r.object({ noteId: r.integer() });
  static readonly database = r.object({ noteId: r.integer() });

  via() {
    return ['database'] as const;
  }

  toDatabase(data: NotificationData<typeof NoteSharedNotification>): DatabaseInput<typeof NoteSharedNotification> {
    return { noteId: data.noteId };
  }
}
```

- **`static notification`** is the stable name that the queue and the table store. Never the class name: renaming the class must
  not break what waits in the queue or lies in the table.
- **`static schema`** describes the data a notification is sent with, as JSON: ids, not records. The data is checked when it is
  sent and again before it is delivered. The channels get the schema's output (see
  [data the schema changes](#data-the-schema-changes)).
- **`via(recipient, data)`** returns the channels for this recipient, and may be `async`.
- **A method per channel**: `toDatabase()` for `database`, `toMail()` for `mail` and `toChat()` for `chat`.
- **`static database`** checks what the database channel stores. Only the fields it describes are kept. Change data in
  `toDatabase()`, not here (see [the database channel](#the-database-channel)).
- **`static queue`** picks the queue, `connection`, `delay`, `tries` and `backoff` of the notification's job. A `delay` is seconds or a duration, from 0 to 2,147,483,647 seconds, or the start stops with Q6. A `backoff` is seconds or a duration, or a list of them: `[10, { minutes: 1 }]`; each entry is at most 2,147,483,647 seconds, or the start stops with Q6. Its mail goes to
  the same queue and connection, with the mail's own retries. Without `tries` the job tries three times, 10 seconds and then a
  minute apart. The job has 60 seconds; a delivery that needs longer is work for a job of its own with a `timeout`.

The class is built through the container for each delivery, so its constructor gets what it asks for. A module lists its
notifications, and only a listed notification can be sent:

```ts
export default defineModule({ name: 'notes', routes, notifications: [NoteSharedNotification] });
```

`marmeon dev` and `marmeon build` warn about a notification class that no module lists (see the [development server](console.md#the-development-server)).

`implements Notification<'user'>` checks `via()` and the channel methods where the class is written. Where a notification is
sent, the compiler checks the rest: a kind of recipient the app does not have, an id of the wrong type, data the schema does not
take, a channel the app does not have or a channel without its method, and a field of `toDatabase()` that `static database` does
not describe. Each error says what is wrong.

### Data the schema changes

A schema may change its data: trim it, or turn a string into a `Date`. You send its input, and `via()` and the `to…()`
methods get its output, typed as `NotificationData<typeof YourNotification>`. This is about `static schema` only:
`static database` has to read its own output back unchanged, because the inbox reads the stored output through it (see
[the database channel](#the-database-channel)). The change is applied once, and `send()`, `sendNow()` and the
[notification fake](fakes.md#notifications) give the channels the same value. The output does not have to be JSON.

The queue keeps the checked data when the schema reads it back as the same value. That is so for a schema that only
checks, trims or fills a default. When the schema does not, or that read fails, as with a prefix or a number made from a
string, the queue keeps the data as you sent it, encrypted like every notification, and the schema is applied at the
delivery. A class instance the schema makes counts as not read back, because two instances cannot be shown to be the
same (a `Date`, a `URL` and a `Temporal` value can). A check that fails only in the second read, such as a database rule
that loses its connection, has the same effect.

Two things follow when the queue keeps the data as you sent it. Fields the schema does not describe are kept in the job
too, so pass only what the notification needs. A value the schema makes itself, such as a random default, is made again
for each delivery and each retry, so make it before you send.

Data that is not plain JSON, such as `Infinity` or a class instance you send, cannot be kept as you sent it. The queue
then keeps the JSON of the checked output if the schema reads that back with the same JSON, and otherwise the
send throws a `NotificationDataError`. What that JSON does not hold, such as a private field, is lost, so send plain data.

`static schema` can throw instead of reporting an issue. The error of the send, the log and the failed job then name the class of
what it threw. They leave out its text, because that text can quote the data. See
[secrets in payloads](queues.md#secrets-in-payloads).

## Recipients

A kind of recipient is declared once, and the module that owns it says how a delivery finds it again. A worker never gets a
record carried in a job, which would be stale by then: it gets the kind and the id, and reads the recipient as it is now.

```ts title="modules/auth/UserRecipients.ts"
import type { RecipientResolver } from '@marmeon/notifications';
import { UserRepository } from './UserRepository.ts';
import type { User } from './users.ts';

declare module '@marmeon/notifications' {
  interface NotificationRecipients {
    user: User;
  }
}

export class UserRecipients implements RecipientResolver<'user'> {
  readonly #users: UserRepository;

  constructor(users: UserRepository) {
    this.#users = users;
  }

  find(id: number): Promise<User | undefined> {
    return this.#users.find(id);
  }

  locale(user: User): string | null {
    return user.locale;
  }
}
```

The auth module lists it: `defineModule({ name: 'auth', recipients: { user: UserRecipients }, … })`. `find()` returning nothing
drops the notification: the account is gone. `locale()` decides the language of the notification's mail, through
`Translators.for()`, and without it the mail speaks `APP_LOCALE`. The
[localization](localization.md#translators-any-language-anywhere) page explains why the recipient's language counts, never the
request's.

The start fails for two notifications with one name, a class without `static notification`, two resolvers for one kind of
recipient, or an unknown connection.

## Sending notifications

Inject `Notifications`:

| Method | What it does |
| --- | --- |
| `send(recipient, Notification, data, { delay }?)` | Checks now, and queues one job per recipient. `delay` is seconds, or a [`Duration`](time.md#spans-of-time), at most 2,147,483,647 seconds (more is a `QueueError`). The `sync` queue connection delivers without it and logs one warning per notification. |
| `sendNow(recipient, Notification, data)` | Delivers in the calling process. |

`send()` takes one recipient or a list. It checks the class, the kinds of recipient and the data at once, so a mistake fails
where it was made, and then queues one job per recipient. The job is encrypted, since a notification's data is the app's. Inside a
transaction it is queued with the commit, and a rollback sends nothing.

`sendNow()` is for code that already runs in a worker, such as a job or a queued listener: a second job would only add a hop.
The sign-in notification above is sent by a queued listener of the `SignedIn` event of `@marmeon/auth`:

```ts title="modules/auth/listeners/NotifyAboutNewSignIn.ts"
import type { SignedIn } from '@marmeon/auth';
import type { EventPayload } from '@marmeon/core';
import { Notifications } from '@marmeon/notifications';
import { NewSignInNotification } from '../notifications/NewSignInNotification.ts';

export class NotifyAboutNewSignIn {
  static readonly queue = {};

  readonly #notifications: Notifications;

  constructor(notifications: Notifications) {
    this.#notifications = notifications;
  }

  async handle(payload: EventPayload<typeof SignedIn>): Promise<void> {
    if (payload.via !== 'attempt') return;
    await this.#notifications.sendNow({ type: 'user', id: payload.userId as number }, NewSignInNotification, { at: payload.at, ip: payload.ip, agent: payload.userAgent });
  }
}
```

A delivery, in a worker or by `sendNow()`, finds the recipient again, asks `via()`, picks the recipient's language and runs the
channels in **one transaction** of the notifications' connection: the `database` row first, the other channels after it. The
notification's id is the row's id. The delivery records that id in `notification_delivery_proofs` in the same transaction. A job
that runs again after a delivery that committed finds it and stops, also when the notification was deleted since. In an app
that has not migrated that table, such a job finds only the row, and delivers a deleted notification again.

The record has limits. It protects the job that `send()` queues: an app's own job or listener that runs again and calls
`send()` or `sendNow()` makes a new id and delivers again. `delivery.id` stays the same only over the attempts of that one job.
Only a delivery with the `database` channel writes the record, and a job that runs again stops only if `via()` chooses
`database` again. It covers only what is written on the notifications' connection. Another queue or an external channel needs
its own protection, such as a `database` queue on that connection or an idempotency key at the receiver. On a queue other than
the database's, a crash or a failed push right after the commit can lose a mail that waited for it. A `database` queue on the
notifications' connection keeps the queued mail in the delivery's transaction. `notifications:prune` deletes the record after 30
days by default ([The notifications table](#the-notifications-table)): a job that runs again later can deliver again.

After a deploy, a job the worker cannot read does not fail: it waits, like any [job](queues.md#deploying-while-jobs-wait) this
worker cannot run, for a worker that can. That is a notification the worker does not know, renamed or from a newer version
during a rolling deploy, and data that no longer matches the schema. It fails only after six hours, and its error names the
fields of the data, never the values. A channel the app does not have fails at once.

## Channels

### The database channel

`toDatabase(data, recipient)` returns what the row keeps, and `static database` checks it: a field the schema does not describe
stays out. The [inbox](#the-inbox) reads the rows back, and `notificationData(row, NewSignInNotification)` gives a row's data
typed, or `undefined` for a row of another kind or one a deploy changed.

The row keeps the output of `static database`, and `notificationData()` reads that output through the same schema again. So
let the schema only check, trim or fill defaults, and make every other change in `toDatabase()`. `r.number()`,
`r.integer()` and `r.boolean()` are fine, too: they turn text into a value that they also take.

```ts
static readonly database = r.object({ code: r.string() });

toDatabase(data: NotificationData<typeof InvoiceNotification>): DatabaseInput<typeof InvoiceNotification> {
  return { code: `INV-${data.code}` };
}
```

A schema that adds the prefix itself would read the row as `INV-INV-7`. One that takes only a string but stores something
else, such as `r.string().transform(Number)`, would read it as `undefined`. The notification is delivered all the same, and
the first such delivery of each class in a process logs a warning. When you move the change into `toDatabase()` and let the
schema describe what the row holds, the rows written before read correctly too. A string that becomes a `Date` is fine as
long as the schema also takes the full ISO time that the row keeps.

Keep `static database` synchronous. `notificationData()` throws a `TypeError` for an asynchronous one, also when only its value
is a promise, as another library's schema can give. The delivery does not check what such a schema reads back. A `transform()`
of `r` that returns a promise without `async` fails the delivery (see [validation](validation.md#cleaning-a-string-before-its-checks)).

If `static database` throws, the delivery fails with an error that names the class of what it threw, such as `TypeError`,
never its text, which can quote the data. The same holds for an output that cannot be made JSON.

### The mail channel

`toMail(recipient, data, t)` returns a mail, and `t` speaks the **recipient's** language. The mail is queued on the
notification's queue: composed now and sent by a mail job with its own retries, so a mail server that is down never repeats the
row or another channel. The channel needs `@marmeon/mail` and a queue. The [mail](mail.md) page covers mails.

A notification can also come from a package. The package exports the class, and your app lists it in a module's
`notifications` and sends it like its own. To put its mail into your app's frame, the class injects `MailLayout` of
`@marmeon/mail` and passes it with `t.locale` to its mail. This one reuses `InviteMail` of
[Mails of a package](mail.md#mails-of-a-package):

```ts title="src/InvitedNotification.ts"
import type { Translator } from '@marmeon/core';
import { MailLayout } from '@marmeon/mail';
import { rules as r } from '@marmeon/validation';
import { InviteMail } from './InviteMail.ts';

export class InvitedNotification {
  static readonly notification = 'invites.invited';
  static readonly schema = r.object({});
  static readonly inject = [MailLayout] as const;

  readonly #layout: MailLayout;

  constructor(layout: MailLayout) {
    this.#layout = layout;
  }

  via(_recipient: { readonly email: string }) {
    return ['mail'] as const;
  }

  toMail(recipient: { readonly email: string }, _data: object, t: Translator) {
    return new InviteMail(this.#layout, recipient.email, t.locale);
  }
}
```

`static inject` names what the constructor needs, because an installed package without a `"marmeon"` field gets no list
derived for it ([injected classes](package-development.md#injected-classes)).

Your app lists it in a module:

```ts
import { InvitedNotification } from '@acme/invites';
import { defineModule } from '@marmeon/core';

export default defineModule({ name: 'team', notifications: [InvitedNotification] });
```

The class has no `implements Notification<'user'>`, because the kinds of recipient belong to the app. Type the recipient of
`via()` by what the class needs: the compiler compares it with your app's recipient where you send the notification.
`@marmeon/mail` is a peer dependency of the package. In an app where `MailLayout` is not bound, the class cannot be built
and its delivery fails, even when `via()` names no `mail`.

### The live channel

With `@marmeon/live` installed, `via()` may return `'live'`. Once the delivery committed, the recipient's open tabs hear a hint
on `notificationsChannel(recipient)`, and what follows that channel, such as a bell, reloads. A hint from a worker reaches the
web servers with `LIVE_DRIVER=database` or `LIVE_DRIVER=redis`, not with `memory`. The [real-time updates](realtime.md#sending-hints) page explains hints.

### The chat channel

With `@marmeon/chat-notifications` installed, `via()` may return `'chat'`, and `toChat(recipient, data, t)` returns a message for
Slack, Discord or Microsoft Teams. `to` is a named destination from `CHAT_WEBHOOKS`, or the recipient's own webhook address:

```ts title="modules/orders/notifications/LargeOrderNotification.ts"
import type { ChatMessage } from '@marmeon/chat-notifications';
import type { Notification, NotificationData } from '@marmeon/notifications';
import { rules as r } from '@marmeon/validation';

export class LargeOrderNotification implements Notification<'user'> {
  static readonly notification = 'orders.large';
  static readonly schema = r.object({ number: r.string(), total: r.string() });

  via() {
    return ['chat'] as const;
  }

  toChat(_user: unknown, data: NotificationData<typeof LargeOrderNotification>): ChatMessage {
    return {
      to: 'ops',
      title: 'Large order',
      text: `Order ${data.number} is over the limit.`,
      fields: [{ label: 'Total', value: data.total }],
    };
  }
}
```

`toChat()` gets the recipient's record, the data and a translator in the recipient's language, like `toMail()`.

The message is queued on the notification's queue, as the job `marmeon.chat`, and a worker posts it. With a database queue on the
connection of the notification it commits with the delivery. A webhook that is down retries the chat message alone, never the
notification's other channels. A recipient's own address that its driver refuses, including an empty or over-long one, skips the
chat message with one warning that names the host, and the delivery's other channels commit. A mistake in your code or
configuration, such as a name `CHAT_WEBHOOKS` does not list, an unknown driver, a malformed message or a missing queue, fails the
delivery at once. The [chat notifications](chat-notifications.md) page covers the message, the destinations and the providers.

### A channel of your own

A channel is a class with `deliver(delivery)`. Add its name to `NotificationChannelMap`, with what a notification needs for it,
and register it when your provider boots. The app lists the provider, as the [service providers](providers.md) page shows:

```ts title="modules/sms/SmsServiceProvider.ts"
import type { Application, ServiceProvider } from '@marmeon/core';
import { NotificationChannels } from '@marmeon/notifications';
import { SmsChannel } from './SmsChannel.ts';

declare module '@marmeon/notifications' {
  interface NotificationChannelMap {
    sms: { toSms(recipient: any, data: any): string };
  }
}

export class SmsServiceProvider implements ServiceProvider {
  boot(app: Application): void {
    app.container.make(NotificationChannels).add('sms', (container) => container.make(SmsChannel));
  }
}
```

`deliver()` gets the notification's id, its instance, the recipient's record, the data, a translator in the recipient's language
and the queue to use. It runs inside the delivery's transaction: what it writes or queues commits with the row. A channel that
talks to the outside world queues a job of its own, so a retry repeats only that, and work that must wait for the commit goes
through `afterCommit()`.

> [!WARNING]
> A push message passes the push service of the browser's vendor and shows on a lock screen. A push channel of your own should send
> a generic text, such as "You have a new notification", never the notification's content: the details load after the click,
> behind the sign-in, from the inbox.

## The Inbox

The `Inbox` reads and changes a recipient's notifications, and every method takes **whose**:

| Method | What it does |
| --- | --- |
| `count(recipient)` | How many are unread: the bell's number. |
| `unread(recipient, { limit = 20 }?)` | The unread ones, newest first. |
| `latest(recipient, { limit = 50 }?)` | The latest, read or not. |
| `page(recipient, { cursor?, perPage = 20, encrypter })` | A page for "load more", newest first, at most 500. |
| `markRead(recipient, id)`, `delete(recipient, id)` | One notification. `false` when the recipient has none with this id. |
| `markAllRead(recipient)`, `deleteAll(recipient)` | All of them, and how many. |

`unread()` and `latest()` return rows with `id`, `type`, `data`, `readAt` and `createdAt`, the times as ISO strings. `page()`
returns them as `data`, with `meta.nextCursor` for the next page.

Every statement carries the recipient, so an id of somebody else's notification finds nothing and changes nothing. Answer 404
for it, as for an id that does not exist:

```ts title="modules/notifications/controllers/MarkNotificationReadController.ts"
import type { Authenticated } from '@marmeon/auth';
import { abort, Controller, type HttpContext } from '@marmeon/http';
import { Inbox } from '@marmeon/notifications';

export class MarkNotificationReadController extends Controller {
  readonly #inbox: Inbox;

  constructor(inbox: Inbox) {
    super();
    this.#inbox = inbox;
  }

  async handle(ctx: HttpContext<Authenticated, { notification: string }>) {
    if (!(await this.#inbox.markRead({ type: 'user', id: ctx.user.id }, ctx.params.notification))) abort(404);
    return this.json({ read: ctx.params.notification });
  }
}
```

Take the recipient from who is signed in, never from the request's input. An id that is no UUID is refused before any query.
`page()` encrypts its cursor with the app's key and binds it to the recipient: inject the `Encrypter` and pass it. A forged
cursor, or one of another recipient's list, answers 400.

## The notifications table

`make:notifications-table` writes two migrations into the `system` module, or the module `--module` names. It is `marmeon publish
@marmeon/notifications`: when your app has both already, it writes nothing and ends with exit code 0. The migrations run on
`NOTIFICATIONS_CONNECTION`. The table `notifications` holds `id`, `recipient_type`, `recipient_id`, `type`, `data`, `read_at` and `created_at`.

The second table, `notification_delivery_proofs`, holds the record of each delivery through the `database`
channel, its *delivery proof*: the notification's `id` and `delivered_at`.
It holds nothing about the recipient or the content, so `deleteAll()` leaves it. An existing app gets it with
`pnpm marmeon make:notifications-table` (or `marmeon publish @marmeon/notifications`) and `pnpm marmeon migrate`; then restart
the workers. Without the table, deliveries work, and a repeated job delivers a deleted notification again. On a connection with
`managed: false`, a running worker sees the table only after a restart, and on MySQL the role needs a privilege on it.
Otherwise deliveries run without the record, and nothing reports it.

| Variable | Default | Effect |
| --- | --- | --- |
| `NOTIFICATIONS_CONNECTION` | `default` | The database connection of the `notifications` and `notification_delivery_proofs` tables. |

Notifications are the app's own data. Unlike the cache, they join the app's transactions on their connection. A listener of the
starter kit's `AccountDeleted` event can delete a user's notifications with `deleteAll()` inside the deletion's transaction.
Where you choose ids yourself, do that: a new account with the same id reads what is left ([when an id is used again](authentication.md#when-an-id-is-used-again)).

`notifications:prune` deletes, in one statement, the notifications read more than 30 days ago. `--days` changes the age, and
unread ones go only with `--unread-days`. A second statement deletes the delivery proofs older than 30 days, and
`--delivery-days` changes that age; `--days` and `--unread-days` do not affect them. Keep it clearly longer than
[`queue:prune-failed --hours`](queues.md#failed-jobs), a week by default: a proof ages from the delivery, a failed job from its
failure, which comes later. Once the proof and the notification are gone, a job that runs again delivers again. This can happen
in an app that never prunes failed jobs. A blank value of any of the three
options is a wrong call (exit code 2), not 0 days. Schedule the command:

```ts title="modules/system/schedule.ts"
import { defineSchedule } from '@marmeon/scheduler';

export const schedule = defineSchedule((s) => {
  s.command('notifications:prune', ['--days=30']).daily().at('03:30').withoutOverlapping().onOneServer();
});
```

### MySQL

Select MySQL with `DB_DRIVER=mysql` ([MySQL](database.md#mysql)); this is how the `database` channel and the inbox work on it. MariaDB is not supported ([D28](errors.md#server-error-codes)). A notification's
`id` is the table's primary key, so a delivery that runs twice stores no second row: the second run finds the delivery's record or the row and
stops. When two runs race, the second waits for the first and stops, or delivers if the first rolls back. After a deadlock or a lock wait timeout the job runs
again, and stops then if the other run committed. Without `notification_delivery_proofs`, the second insert fails on the duplicate key and the job runs again. The inbox pages by `created_at` and `id`, so notifications that came in
the same millisecond keep one order from page to page.

A recipient's `type` must be a string: MySQL compares a number with text as numbers, so the store refuses anything else with a `NotificationError`.

Each table must be exactly what its migration of `make:notifications-table` creates: the same columns and types, text columns that compare byte
by byte (the recipients `Ab` and `ab` stay two recipients, and one never reads the other's notifications), one unique index on `id`, the same
other indexes, no foreign keys, no triggers (a trigger is only visible to a role with the `TRIGGER` privilege on the table, see [MySQL](database.md#the-catalog-of-mysql)) and the InnoDB engine. The record table has its one unique index on `id` and one index on `delivered_at`.
On first use the store compares each table and refuses one that differs, before it
writes anything, with error [D6](errors.md#server-error-codes) that names the first difference and the statement that fixes it.

## Testing

A test app replaces `Notifications` with a fake. A send is checked as for real and recorded, and `deliver()` delivers what was
recorded, the rows and the queued mails included. The test below posts to a share route of the notes module, whose controller
sends `NoteSharedNotification` with the note's id to the user with the posted address:

```ts title="modules/notes/share-notification.test.ts"
import { Inbox } from '@marmeon/notifications';
import { createTestApp } from '@marmeon/testing';
import { expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { UserFactory } from '#modules/auth';
import { NoteRepository } from './NoteRepository.ts';
import { NoteSharedNotification } from './notifications/NoteSharedNotification.ts';

it('notifies the person a note is shared with', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create();
  const bob = await app.factory(UserFactory).create({ email: 'bob@example.com' });
  const note = await app.make(NoteRepository).insert({ user_id: ada.id, title: 'Groceries', body: '' });
  await app.actingAs(ada).post(`/notes/${note.id}/share`, { form: { email: 'bob@example.com' } }).assertRedirect();
  app.notifications.assertSent({ type: 'user', id: bob.id }, NoteSharedNotification, { noteId: note.id });
  await app.notifications.deliver();
  expect(await app.make(Inbox).count({ type: 'user', id: bob.id })).toBe(1);
});
```

`assertSentTimes`, `assertNotSent` and `assertNothingSent` check the rest. `createTestApp(app, { notifications: 'real' })` keeps the
real service, and then `app.queue.work()` runs the jobs. The [fakes](fakes.md#notifications) page covers every fake. A message of the `chat` channel is recorded on `app.chat`, as [fakes](fakes.md#chat) shows.
