import { Application, Clock, CommandArgumentsError } from '@marmeon/core';
import type { CommandInput } from 'marmeon';
import { NotificationStore } from './store.ts';

/** The migration `make:notifications-table` copies — a real file, so the tests run exactly what apps get. */
export const NOTIFICATIONS_MIGRATION = new URL(
  '../stubs/migrations/0001_01_01_000000_create_notifications_table.ts',
  import.meta.url,
);

/** The migration of the delivery proofs, which `make:notifications-table` copies as well. */
export const NOTIFICATION_PROOFS_MIGRATION = new URL(
  '../stubs/migrations/0001_01_01_000001_create_notification_delivery_proofs_table.ts',
  import.meta.url,
);

/** A value given with no digits (`--days=`, or only spaces): `Number()` makes it 0. */
const blank = (value: unknown): boolean => typeof value === 'string' && value.trim() === '';

/** `marmeon make:notifications-table [--module=system]`: the migrations of `notifications` and its delivery proofs into an app module. */
export class MakeNotificationsTableCommand {
  static command = 'make:notifications-table';
  static description = 'Create the migrations for the database notification channel (notifications, delivery proofs)';
  static usage = '[--module=system]';
  static options = { module: { type: 'string', short: 'm' } } as const;

  readonly #app: Application;

  constructor(app: Application) {
    this.#app = app;
  }

  async handle(input: CommandInput): Promise<number> {
    const [{ publishOwnMigrations }, { NotificationServiceProvider }] = await Promise.all([
      import('@marmeon/database/internal'),
      import('./index.ts'),
    ]);

    return publishOwnMigrations(input, new URL('../', import.meta.url), NotificationServiceProvider, this.#app.providers);
  }
}

const DAY = 86_400_000;

/**
 * `marmeon notifications:prune [--days=30] [--unread-days=N] [--delivery-days=30]`: deletes notifications read more than
 * `--days` ago — and, with `--unread-days`, unread ones older than that (kept by default: unread is unread) —, and the
 * delivery proofs older than `--delivery-days`, where the app has their table. One statement each, the time from the
 * app's `Clock`. For the scheduler: `s.command('notifications:prune').daily().at('03:30').onOneServer()`.
 */
export class PruneNotificationsCommand {
  static command = 'notifications:prune';
  static description = 'Delete old read notifications and delivery proofs (and, with --unread-days, old unread ones)';
  static usage = '[--days=30] [--unread-days=N] [--delivery-days=30]';
  static options = {
    days: { type: 'string' },
    'unread-days': { type: 'string' },
    'delivery-days': { type: 'string' },
  } as const;

  readonly #store: NotificationStore;
  readonly #clock: Clock;

  constructor(store: NotificationStore, clock: Clock) {
    this.#store = store;
    this.#clock = clock;
  }

  async handle({ options, output }: CommandInput): Promise<number> {
    const days = options.days === undefined ? 30 : Number(options.days);
    const unreadDays = options['unread-days'] === undefined ? undefined : Number(options['unread-days']);

    // A blank value is `Number('') === 0`: `--days=` would delete every read notification.
    if (blank(options.days) || !Number.isFinite(days) || days < 0) {
      throw new CommandArgumentsError(
        `--days must be a number ≥ 0 (notifications read longer ago than that are deleted), not ${String(options.days)}.`,
      );
    }

    if (unreadDays !== undefined && (blank(options['unread-days']) || !Number.isFinite(unreadDays) || unreadDays < 0)) {
      throw new CommandArgumentsError(
        `--unread-days must be a number ≥ 0 (unread notifications older than that are deleted), not ${String(options['unread-days'])}.`,
      );
    }

    const deliveryDays = options['delivery-days'] === undefined ? 30 : Number(options['delivery-days']);

    if (blank(options['delivery-days']) || !Number.isFinite(deliveryDays) || deliveryDays < 0) {
      throw new CommandArgumentsError(
        `--delivery-days must be a number ≥ 0 (delivery proofs older than that are deleted), not ${String(options['delivery-days'])}.`,
      );
    }

    const now = this.#clock.now();
    // Not before 1970: a larger age keeps everything, and its date would be one that no database stores.
    const before = (age: number) => new Date(Math.max(0, now - age * DAY));
    const deleted = await this.#store.prune({
      readBefore: before(days),
      unreadBefore: unreadDays === undefined ? undefined : before(unreadDays),
    });

    const proofs = await this.#store.pruneProofs(before(deliveryDays));
    const andProofs = proofs === undefined ? '' : ` and ${proofs} delivery ${proofs === 1 ? 'proof' : 'proofs'}`;

    output.success(`Pruned ${deleted} ${deleted === 1 ? 'notification' : 'notifications'}${andProofs}.`);

    return 0;
  }
}
