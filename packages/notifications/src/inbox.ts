import type { StandardSchemaV1 } from '@marmeon/core';
import type { DatabaseData, NotificationStatics, RecipientRef } from './notification.ts';
import type { CursorEncrypter, CursorPaginated } from '@marmeon/database';
import type { NotificationStore, StoredNotification } from './store.ts';

/**
 * A recipient's notifications of the `database` channel — **always bound to the recipient**: every method takes
 * whose notifications it reads or changes, and an id of somebody else's notification finds nothing. The recipient comes
 * from who is signed in — never from the request's input. Where the app has the table of delivery proofs, deleting a
 * notification leaves its proof, and until that is pruned a job that runs again does not bring it back
 * (`docs/notifications.md#sending-notifications`). See `docs/notifications.md#the-inbox`.
 */
export class Inbox {
  readonly #store: NotificationStore;

  /** @internal Built by the container. */
  constructor(store: NotificationStore) {
    this.#store = store;
  }

  /** The recipient's unread notifications, newest first (at most `limit`, default 20). */
  unread(recipient: RecipientRef, { limit = 20 }: { limit?: number } = {}): Promise<StoredNotification[]> {
    return this.#store.list(recipient, { unread: true, limit });
  }

  /** The recipient's notifications, read or not, newest first (at most `limit`, default 50). */
  latest(recipient: RecipientRef, { limit = 50 }: { limit?: number } = {}): Promise<StoredNotification[]> {
    return this.#store.list(recipient, { limit });
  }

  /**
   * A page of the recipient's notifications, newest first, for "load more": the next `perPage` (default 20) after `cursor`
   * (`meta.nextCursor` of the page before). The cursor is encrypted with the app key — inject `Encrypter` and pass it; one that is
   * not this list's answers 400.
   */
  page(
    recipient: RecipientRef,
    options: { cursor?: string | null | undefined; perPage?: number; encrypter: CursorEncrypter },
  ): Promise<CursorPaginated<StoredNotification>> {
    return this.#store.page(recipient, options);
  }

  /** How many of the recipient's notifications are unread — the bell's number. */
  count(recipient: RecipientRef): Promise<number> {
    return this.#store.count(recipient);
  }

  /**
   * Marks one of the recipient's notifications read. `false` when the recipient has none with this id (unknown, or
   * somebody else's — answer 404 for both); `true` also when it was read already.
   */
  markRead(recipient: RecipientRef, id: string): Promise<boolean> {
    return this.#store.markRead(recipient, id);
  }

  /**
   * Deletes one of the recipient's notifications. `false` when the recipient has none with this id (unknown, or somebody
   * else's — answer 404 for both).
   */
  delete(recipient: RecipientRef, id: string): Promise<boolean> {
    return this.#store.delete(recipient, id);
  }

  /** Marks all of the recipient's notifications read — how many were unread. */
  markAllRead(recipient: RecipientRef): Promise<number> {
    return this.#store.markAllRead(recipient);
  }

  /** Deletes all of the recipient's notifications — how many: the recipient is gone (a deleted account). */
  deleteAll(recipient: RecipientRef): Promise<number> {
    return this.#store.deleteAll(recipient);
  }
}

/**
 * What a stored notification of class `N` holds — checked against `static database` (a row written before a deploy
 * changed it reads as `undefined`, not as something it is not). The row holds the schema's output, so a schema that changes its
 * own output gives `undefined` or data changed twice (`docs/notifications.md#the-database-channel`):
 *
 * ```ts
 * const signIn = notificationData(row, NewSignInNotification);   // DatabaseData<typeof NewSignInNotification> | undefined
 * ```
 */
export function notificationData<
  N extends NotificationStatics & { readonly database: NonNullable<NotificationStatics['database']> },
>(row: StoredNotification, notification: N): DatabaseData<N> | undefined {
  if (row.type !== notification.notification) return undefined;
  const result = notification.database['~standard'].validate(row.data);

  const value = valueOf(result);

  if (!(result instanceof Promise) && result.issues) return undefined;
  if (value instanceof Promise) {
    throw new TypeError(
      `static database of ${notification.notification} validates asynchronously — notificationData() needs a synchronous schema.`,
    );
  }

  return value as DatabaseData<N>;
}

/**
 * The value of a schema's answer: a promise where the schema is asynchronous, or gives one as its value, also next to issues.
 * Whoever drops that promise leaves nothing behind: its rejection cannot end the process.
 */
export function valueOf(result: ReturnType<StandardSchemaV1['~standard']['validate']>): unknown {
  if (result instanceof Promise) {
    result.then(valueOf).catch(() => {});

    return result;
  }

  let value: unknown;

  try {
    value = (result as { readonly value?: unknown }).value;
  } catch (error) {
    // Next to issues the value does not count.
    if (result.issues) return undefined;
    throw error;
  }

  if (value instanceof Promise) value.catch(() => {});

  return value;
}
