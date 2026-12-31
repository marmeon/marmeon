import { isDeepStrictEqual } from 'node:util';
import type { Logger, Resolver, StandardIssue, StandardSchemaV1, Translator } from '@marmeon/core';
import type { AnyRecipient, NotificationClass, NotificationInstance, NotificationMail } from './notification.ts';
import { valueOf } from './inbox.ts';
import { NotificationError, NotificationSetupError } from './registry.ts';
import type { NotificationStore } from './store.ts';
import { describeFields, NotificationDataError } from './validate.ts';
import { guardedLog, thrownName, withCode } from '@marmeon/core/internal';

/**
 * One notification on its way to one recipient — what a channel gets. Built where the notification is delivered (a
 * worker, or the process that called `sendNow`), after the recipient was found again.
 */
export interface Delivery {
  /** The notification's id — a UUID, the same over every attempt of its job (the `notifications` row has it). */
  readonly id: string;
  /** Its name, `static notification`. */
  readonly type: string;
  readonly class: NotificationClass;
  /** The instance — built through the container for this delivery. */
  readonly notification: NotificationInstance;
  /** Who it is for, as it was sent: `{ type: 'user', id: 7 }`. */
  readonly recipient: AnyRecipient;
  /** The recipient's record, as its resolver found it now. */
  readonly record: unknown;
  /** Its data — the output of `static schema`. */
  readonly data: unknown;
  /** A translator in the recipient's language (its resolver's `locale()`, else `APP_LOCALE`). */
  readonly translator: Translator;
  /** Where queued work of the delivery goes (the notification's `static queue`): its mail, for one. */
  readonly queue: { readonly queue?: string; readonly connection?: string };
  /** The container of the delivery's scope (a job's, or the caller's). */
  readonly container: Resolver;
}

/**
 * A way to reach a recipient: a package or an app adds its name to `NotificationChannelMap` and registers it at boot.
 * A delivery's channels run inside one transaction: what a channel writes or queues commits with the `notifications`
 * row. A push channel sends a **generic** text — a notification's text shows on a lock screen and passes the push
 * service. See `docs/notifications.md#a-channel-of-your-own`.
 */
export interface NotificationChannel {
  deliver(delivery: Delivery): Promise<void>;
}

/** Builds a channel for a delivery, from that delivery's container. */
export type ChannelFactory = (container: Resolver) => NotificationChannel;

/** The app's channels by name — `mail` and `database` and whatever packages add. One per application. */
export class NotificationChannels {
  readonly #factories = new Map<string, ChannelFactory>();

  add(name: string, factory: ChannelFactory): this {
    if (this.#factories.has(name))
      throw new NotificationSetupError(
        withCode('Q6', `Two notification channels are named "${name}" — a channel's name is what via() returns.`),
      );
    this.#factories.set(name, factory);

    return this;
  }

  has(name: string): boolean {
    return this.#factories.has(name);
  }

  names(): string[] {
    return [...this.#factories.keys()];
  }

  /** @internal Builds a channel; the notification sender does. */
  make(name: string, container: Resolver): NotificationChannel {
    const factory = this.#factories.get(name);

    if (!factory) {
      const hint =
        name === 'mail'
          ? " (the mail channel needs @marmeon/mail in the app: marmeon add mail, or add MailServiceProvider to the app's providers)"
          : '';

      throw new NotificationError(
        `via() returned the channel "${name}", which this app does not have${hint}. Channels: ${this.names().join(', ') || 'none'}.`,
      );
    }

    return factory(container);
  }
}

/**
 * The `database` channel: a row in `notifications` — what `toDatabase()` returned, as `static database` describes it. It reports,
 * once per class, a synchronous schema that does not read its output back.
 */
export class DatabaseChannel implements NotificationChannel {
  readonly #store: NotificationStore;
  readonly #logger: Logger;
  readonly #reported: WeakSet<NotificationClass>;

  constructor(store: NotificationStore, logger: Logger, reported: WeakSet<NotificationClass>) {
    this.#store = store;
    this.#logger = logger;
    this.#reported = reported;
  }

  async deliver(delivery: Delivery): Promise<void> {
    const { class: Class, notification } = delivery;
    const toDatabase = (notification as { toDatabase?: (data: unknown, recipient: unknown) => unknown }).toDatabase;

    if (typeof toDatabase !== 'function')
      throw new NotificationError(
        `${Class.name} (${delivery.type}) goes through the database channel, but has no toDatabase(data, recipient) method.`,
      );
    if (!Class.database)
      throw new NotificationError(
        `${Class.name} (${delivery.type}) goes through the database channel and needs static database — the schema of what toDatabase() returns.`,
      );
    const value = await toDatabase.call(notification, delivery.data, delivery.record);
    let asynchronous: boolean;
    let issues: readonly StandardIssue[] | undefined;
    let output: unknown;

    try {
      const pending = Class.database['~standard'].validate(value);
      const result = await pending;

      issues = result.issues;
      // The value itself can be a promise although the schema answered at once: another library's transform() may return one.
      const made = valueOf(result);

      asynchronous = pending instanceof Promise || made instanceof Promise;
      if (!issues) output = await made;
    } catch (error) {
      // No `cause`: what the schema threw may quote the data.
      throw new NotificationDataError(
        `${Class.name} (${delivery.type}): static database threw on what toDatabase() returned (${thrownName(error)}).`,
      );
    }

    if (issues)
      throw new NotificationDataError(
        `${Class.name} (${delivery.type}): toDatabase() returned what static database rejects (fields: ${describeFields(issues)}).`,
        issues,
      );
    // Made once, for the row and the second read: a `toJSON()` may answer differently the next time.
    let json: string | undefined;

    try {
      json = JSON.stringify(output);
    } catch (error) {
      // As above: what a `toJSON()` or a getter threw may quote the data.
      throw new NotificationDataError(
        `${Class.name} (${delivery.type}): the output of static database cannot be stored as JSON (${thrownName(error)}).`,
      );
    }

    // Only what the schema let through is stored (a field it does not know stays out).
    await this.#store.insert({ id: delivery.id, recipient: delivery.recipient, type: delivery.type, json });

    // Only a schema that answers at once is asked again: `notificationData()` refuses the other kind, which may query a database.
    // Inside the transaction on purpose: no I/O, and what it says about the class stays true after a rollback.
    if (asynchronous || json === undefined || this.#reported.has(Class)) return;
    const problem = rereadProblem(Class.database, json);

    if (problem === undefined) return;
    this.#reported.add(Class);
    // A log sink that fails does not fail the delivery.
    guardedLog(() =>
      this.#logger.warn(
        `${Class.name} (${delivery.type}): static database does not read its own output back unchanged: ${problem}. Change the data in toDatabase() and let static database only check it (docs/notifications.md#the-database-channel).`,
      ),
    );
  }
}

/**
 * What `notificationData()` would make of the row's JSON, if that is not the row. It compares JSON, so checks, a `Date` or a class
 * instance with the same JSON are fine. A difference JSON does not show, such as a private field, is not found. Never throws.
 */
function rereadProblem(schema: StandardSchemaV1, json: string): string | undefined {
  try {
    const result = schema['~standard'].validate(JSON.parse(json));

    const value = valueOf(result);

    if (!(result instanceof Promise) && result.issues)
      return `it rejects what the row keeps (fields: ${describeFields(result.issues)}), so notificationData() returns undefined`;
    if (value instanceof Promise) return 'it answers asynchronously on what the row keeps, so notificationData() throws';

    try {
      // Parsed again: the schema may have changed its input in place.
      if (isDeepStrictEqual(JSON.parse(JSON.stringify(value)), JSON.parse(json))) return undefined;
    } catch {
      // A value without JSON is not the row's.
    }

    return 'it changes what the row keeps, so notificationData() returns other data than the row';
  } catch (error) {
    return `it throws on what the row keeps (${thrownName(error)}), so notificationData() throws`;
  }
}

/** Queues a mail — `mailer.queue` of @marmeon/mail, so its transport (and its retries) are the mail job's. */
export type QueueMail = (
  mail: NotificationMail,
  options: { readonly queue?: string; readonly connection?: string },
) => Promise<unknown>;

/**
 * The `mail` channel: `toMail(recipient, data, t)` composes the mail in the recipient's language, and it is **queued**
 * (`mailer.queue`: composed now, encrypted, sent by a worker) on the notification's queue. A mail server that is down
 * retries the mail alone — never the notification's other channels. With a database queue on the same connection the
 * queued mail is part of the delivery's transaction.
 */
export class MailChannel implements NotificationChannel {
  readonly #queue: QueueMail;

  constructor(queue: QueueMail) {
    this.#queue = queue;
  }

  async deliver(delivery: Delivery): Promise<void> {
    const { class: Class, notification } = delivery;
    const toMail = (
      notification as {
        toMail?: (recipient: unknown, data: unknown, t: Translator) => NotificationMail | Promise<NotificationMail>;
      }
    ).toMail;

    if (typeof toMail !== 'function')
      throw new NotificationError(
        `${Class.name} (${delivery.type}) goes through the mail channel, but has no toMail(recipient, data, t) method.`,
      );
    const mail = await toMail.call(notification, delivery.record, delivery.data, delivery.translator);

    await this.#queue(mail, delivery.queue);
  }
}
