import type { Clock } from '@marmeon/core';
import { FirstUseCheck } from '@marmeon/core/internal';
import {
  cursorPaginate,
  isUniqueViolation,
  sql,
  type Connection,
  type Connections,
  type CursorEncrypter,
  type CursorPaginated,
} from '@marmeon/database';
import { requireDriver, requireMysqlTables, tableHasColumn, type MysqlTableShape } from '@marmeon/database/internal';
import type { AnyRecipient } from './notification.ts';
import { NotificationError } from './registry.ts';

/** The table `marmeon make:notifications-table` creates (the app owns the migration; this package types it itself). */
export const NOTIFICATIONS_TABLE = 'notifications';
/** The table of the delivery proofs, the second migration of `marmeon make:notifications-table`. */
export const NOTIFICATION_PROOFS_TABLE = 'notification_delivery_proofs';
/** The database drivers the store's SQL is written for. */
export const NOTIFICATION_STORE_DRIVERS = ['sqlite', 'pgsql', 'mysql'] as const;
/** What the database channel says of a connection on a driver the store has no SQL for. */
export const NOTIFICATION_STORE_FEATURE = { what: 'The database channel of notifications' };
/** The columns the store reads and writes; readiness is red while the table lacks one. */
export const NOTIFICATIONS_COLUMNS = ['id', 'recipient_type', 'recipient_id', 'type', 'data', 'read_at', 'created_at'];

interface NotificationTable {
  id: string;
  recipient_type: string;
  recipient_id: string;
  type: string;
  data: unknown;
  read_at: string | Date | null;
  created_at: string | Date;
}
interface NotificationProofTable {
  id: string;
  delivered_at: string | Date;
}
type Tables = { [NOTIFICATIONS_TABLE]: NotificationTable; [NOTIFICATION_PROOFS_TABLE]: NotificationProofTable };

/**
 * The table as the migration of `marmeon make:notifications-table` creates it on MySQL. The store refuses a table that differs, on first use (D6):
 * a notification stays with its recipient only while `recipient_type` and `recipient_id` compare byte by byte. The test of the stub migration on MySQL
 * compares this with the database.
 */
export const NOTIFICATIONS_TABLE_SHAPES: readonly MysqlTableShape[] = [
  {
    table: NOTIFICATIONS_TABLE,
    columns: [
      { name: 'id', type: 'char(36)', nullable: false, text: true },
      { name: 'recipient_type', type: 'varchar(64)', nullable: false, text: true },
      { name: 'recipient_id', type: 'varchar(64)', nullable: false, text: true },
      { name: 'type', type: 'varchar(255)', nullable: false, text: true },
      { name: 'data', type: 'json', nullable: false, text: false },
      { name: 'read_at', type: 'datetime(3)', nullable: true, text: false },
      { name: 'created_at', type: 'datetime(3)', nullable: false, text: false },
    ],
    unique: ['id'],
    indexes: [
      ['recipient_type', 'recipient_id', 'read_at'],
      ['recipient_type', 'recipient_id', 'created_at'],
      ['read_at'],
      ['created_at'],
    ],
  },
];

/**
 * The table of the delivery proofs as its migration creates it on MySQL. Apart from `NOTIFICATIONS_TABLE_SHAPES`: an app that
 * has not migrated it has no table to check.
 */
export const NOTIFICATION_PROOFS_SHAPES: readonly MysqlTableShape[] = [
  {
    table: NOTIFICATION_PROOFS_TABLE,
    columns: [
      { name: 'id', type: 'char(36)', nullable: false, text: true },
      { name: 'delivered_at', type: 'datetime(3)', nullable: false, text: false },
    ],
    unique: ['id'],
    indexes: [['delivered_at']],
  },
];

/** A notification as the inbox reads it: its id, its name (`static notification`), what `toDatabase()` returned, when it was read and came (ISO-8601, UTC). */
export interface StoredNotification {
  readonly id: string;
  readonly type: string;
  readonly data: unknown;
  readonly readAt: string | null;
  readonly createdAt: string;
}

/** A notification's id — a UUID. Anything else is no id of ours (and never reaches a Postgres `uuid` comparison). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isNotificationId(id: unknown): id is string {
  return typeof id === 'string' && UUID.test(id);
}

/**
 * The `notifications` table. Every read and every change of a recipient's notifications is bound to that recipient —
 * `where recipient_type = ? and recipient_id = ?` in the same statement: an id of someone else's notification
 * finds nothing. The app's code uses the `Inbox`, which only offers that.
 *
 * Queries go through the app's connection (`NOTIFICATIONS_CONNECTION`, default `default`) and so join a
 * `connections.transaction()` around them — a delivery writes its row and queues its mail in one transaction.
 */
export class NotificationStore {
  readonly #connections: Connections;
  readonly #connection: string;
  readonly #clock: Clock;
  /** MySQL: the check of the table's shape, kept once it passed. */
  readonly #tableChecked = new FirstUseCheck();
  /** The same for the table of the delivery proofs, checked only where it exists. */
  readonly #proofsChecked = new FirstUseCheck();

  /** @internal Built by the container. */
  constructor(connections: Connections, connection: string, clock: Clock) {
    this.#connections = connections;
    this.#connection = connection;
    this.#clock = clock;
  }

  /** The connection's name — deliveries run in a transaction on it. */
  get connection(): string {
    return this.#connection;
  }

  /** Stores a row: its data, or the `json` a caller already made of it (`undefined` where there is none). */
  async insert(
    row: { readonly id: string; readonly recipient: AnyRecipient; readonly type: string } & (
      | { readonly data: unknown }
      | { readonly json: string | undefined }
    ),
  ): Promise<void> {
    checkType(row.recipient);
    const db = await this.#db();

    await db
      .insertInto(NOTIFICATIONS_TABLE)
      .values({
        id: row.id,
        recipient_type: row.recipient.type,
        recipient_id: String(row.recipient.id),
        type: row.type,
        data: 'json' in row ? (row.json as string) : JSON.stringify(row.data),
        read_at: null,
        created_at: new Date(this.#clock.now()),
      })
      .execute();
  }

  /** Whether a notification with this id was stored already — a delivery that ran before (at-least-once). */
  async exists(id: string): Promise<boolean> {
    if (!isNotificationId(id)) return false;
    const db = await this.#db();

    return (await db.selectFrom(NOTIFICATIONS_TABLE).select('id').where('id', '=', id).executeTakeFirst()) !== undefined;
  }

  /**
   * Whether the connection has the table of the delivery proofs, judged by the schema as last read: an app that has not
   * migrated it delivers without proofs. A table with one of its two columns counts as there, so it fails (on MySQL with
   * D6) instead of passing for a missing one. A lookup that fails throws.
   */
  async keepsProofs(): Promise<boolean> {
    const driver = this.#driver();
    const columns = [];

    for (const column of ['id', 'delivered_at'])
      columns.push(await tableHasColumn(this.#connections, this.#connection, NOTIFICATION_PROOFS_TABLE, column));
    // Also while the schema is changing (`keep: false`): taking that for "no table" would deliver a repeat again.
    if (!columns.some(({ found }) => found)) return false;

    if (driver === 'mysql') {
      await this.#checkShape(
        this.#proofsChecked,
        this.#connections.get<Tables>(this.#connection),
        NOTIFICATION_PROOFS_SHAPES,
        columns.every(({ keep }) => keep),
      );
    }

    return true;
  }

  /**
   * Writes the proof that `id` is delivered, in the delivery's transaction. `false` when an earlier delivery committed one;
   * a run that overlaps another waits for it here. Only where {@link keepsProofs} answered `true`.
   */
  async claim(id: string): Promise<boolean> {
    // No id of ours has a proof, as none has a row.
    if (!isNotificationId(id)) return true;
    const db = await this.#db();
    const insert = db.insertInto(NOTIFICATION_PROOFS_TABLE).values({ id, delivered_at: new Date(this.#clock.now()) });

    // Not `onDuplicateKeyUpdate` on MySQL: the connection counts found rows, so the count would not tell the two cases apart.
    if (this.#driver() === 'mysql') {
      try {
        await insert.execute();
      } catch (error) {
        if (isUniqueViolation(error)) return false;
        throw error;
      }

      return true;
    }

    const result = await insert.onConflict((conflict) => conflict.column('id').doNothing()).executeTakeFirst();

    return result.numInsertedOrUpdatedRows === 1n;
  }

  /** The recipient's notifications, newest first — only the unread ones with `unread: true`. */
  async list(
    recipient: AnyRecipient,
    { unread = false, limit = 50 }: { unread?: boolean; limit?: number } = {},
  ): Promise<StoredNotification[]> {
    checkType(recipient);
    const db = await this.#db();
    let query = db
      .selectFrom(NOTIFICATIONS_TABLE)
      .select(['id', 'type', 'data', 'read_at', 'created_at'])
      .where('recipient_type', '=', recipient.type)
      .where('recipient_id', '=', String(recipient.id));

    if (unread) query = query.where('read_at', 'is', null);
    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(Math.max(1, Math.min(limit, 500)))
      .execute();

    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      data: row.data,
      readAt: iso(row.read_at),
      createdAt: iso(row.created_at)!,
    }));
  }

  /**
   * A page of the recipient's notifications, newest first — keyset by (`created_at`, `id`), the cursor encrypted (`encrypter`): for
   * "load more". A cursor that is not one of this list's answers 400.
   */
  async page(
    recipient: AnyRecipient,
    { cursor, perPage = 20, encrypter }: { cursor?: string | null | undefined; perPage?: number; encrypter: CursorEncrypter },
  ): Promise<CursorPaginated<StoredNotification>> {
    checkType(recipient);
    const db = await this.#db();
    const query = db
      .selectFrom(NOTIFICATIONS_TABLE)
      .select(['id', 'type', 'data', 'read_at', 'created_at'])
      .where('recipient_type', '=', recipient.type)
      .where('recipient_id', '=', String(recipient.id));
    // The recipient's own cursors only (`name`): one of another recipient's inbox does not decrypt here.
    const name = `notifications:${JSON.stringify([recipient.type, String(recipient.id)])}`;
    const page = await cursorPaginate(query, {
      column: 'created_at',
      key: 'id',
      cursor,
      perPage: Math.max(1, Math.min(perPage, 500)),
      direction: 'desc',
      encrypter,
      name,
    });

    return {
      data: page.data.map((row) => ({
        id: row.id,
        type: row.type,
        data: row.data,
        readAt: iso(row.read_at),
        createdAt: iso(row.created_at)!,
      })),
      meta: page.meta,
    };
  }

  /** Deletes one of the recipient's notifications. `false` when the recipient has none with this id — someone else's is no different from none. */
  async delete(recipient: AnyRecipient, id: string): Promise<boolean> {
    checkType(recipient);
    if (!isNotificationId(id)) return false;
    const db = await this.#db();
    const result = await db
      .deleteFrom(NOTIFICATIONS_TABLE)
      .where('recipient_type', '=', recipient.type)
      .where('recipient_id', '=', String(recipient.id))
      .where('id', '=', id)
      .executeTakeFirst();

    return result.numDeletedRows > 0n;
  }

  /** Deletes all of the recipient's notifications — how many. */
  async deleteAll(recipient: AnyRecipient): Promise<number> {
    checkType(recipient);
    const db = await this.#db();
    const result = await db
      .deleteFrom(NOTIFICATIONS_TABLE)
      .where('recipient_type', '=', recipient.type)
      .where('recipient_id', '=', String(recipient.id))
      .executeTakeFirst();

    return Number(result.numDeletedRows);
  }

  /** How many of the recipient's notifications are unread. */
  async count(recipient: AnyRecipient): Promise<number> {
    checkType(recipient);
    const db = await this.#db();
    const row = await db
      .selectFrom(NOTIFICATIONS_TABLE)
      .select((eb) => eb.fn.countAll<number | string>().as('count'))
      .where('recipient_type', '=', recipient.type)
      .where('recipient_id', '=', String(recipient.id))
      .where('read_at', 'is', null)
      .executeTakeFirst();

    return Number(row?.count ?? 0);
  }

  /**
   * Marks one of the recipient's notifications read (one that was read already keeps its time). `false` when the
   * recipient has no notification with this id — someone else's is no different from none.
   */
  async markRead(recipient: AnyRecipient, id: string): Promise<boolean> {
    checkType(recipient);
    if (!isNotificationId(id)) return false;
    const now = new Date(this.#clock.now());
    const db = await this.#db();
    const result = await db
      .updateTable(NOTIFICATIONS_TABLE)
      .set({ read_at: sql<Date>`coalesce(read_at, ${now})` })
      .where('recipient_type', '=', recipient.type)
      .where('recipient_id', '=', String(recipient.id))
      .where('id', '=', id)
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /** Marks all of the recipient's unread notifications read — how many. */
  async markAllRead(recipient: AnyRecipient): Promise<number> {
    checkType(recipient);
    const db = await this.#db();
    const result = await db
      .updateTable(NOTIFICATIONS_TABLE)
      .set({ read_at: new Date(this.#clock.now()) })
      .where('recipient_type', '=', recipient.type)
      .where('recipient_id', '=', String(recipient.id))
      .where('read_at', 'is', null)
      .executeTakeFirst();

    return Number(result.numUpdatedRows);
  }

  /**
   * Deletes, in one statement, the notifications read before `readBefore` — and, with `unreadBefore`, the unread ones
   * that came before it (left alone by default: unread is unread). How many.
   */
  async prune({ readBefore, unreadBefore }: { readBefore: Date; unreadBefore?: Date | undefined }): Promise<number> {
    const db = await this.#db();
    const result = await db
      .deleteFrom(NOTIFICATIONS_TABLE)
      .where((eb) =>
        eb.or([
          eb.and([eb('read_at', 'is not', null), eb('read_at', '<', readBefore)]),
          ...(unreadBefore ? [eb.and([eb('read_at', 'is', null), eb('created_at', '<', unreadBefore)])] : []),
        ]),
      )
      .executeTakeFirst();

    return Number(result.numDeletedRows);
  }

  /** Before the connection is opened: a driver the store has no SQL for gets none. */
  #driver() {
    return requireDriver(
      this.#connections.options(this.#connection).driver,
      NOTIFICATION_STORE_DRIVERS,
      NOTIFICATION_STORE_FEATURE,
    );
  }

  /** Deletes, in one statement, the proofs of deliveries before `before` — how many; `undefined` without their table. */
  async pruneProofs(before: Date): Promise<number | undefined> {
    if (!(await this.keepsProofs())) return undefined;
    const db = await this.#db();
    const result = await db.deleteFrom(NOTIFICATION_PROOFS_TABLE).where('delivered_at', '<', before).executeTakeFirst();

    return Number(result.numDeletedRows);
  }

  async #db() {
    const driver = this.#driver();
    const db = this.#connections.get<Tables>(this.#connection);

    // Before the first statement: on MySQL a recipient is the same recipient only in a table of the shape the migration creates.
    if (driver === 'mysql') await this.#checkShape(this.#tableChecked, db, NOTIFICATIONS_TABLE_SHAPES);

    return db;
  }

  /** MySQL: refuses a table that differs from `shapes` (D6), until a check passed. */
  async #checkShape(
    checked: FirstUseCheck,
    db: Connection<Tables>,
    shapes: readonly MysqlTableShape[],
    keep = true,
  ): Promise<void> {
    await checked.run(
      async () => ({
        value: await requireMysqlTables(db, shapes, {
          what: 'the database channel of notifications',
          command: 'marmeon make:notifications-table',
        }),
        keep,
      }),
      () => this.#connections.inTransaction(this.#connection),
    );
  }
}

/** A recipient's kind is a string: MySQL compares a number with text as numbers, so `0` equals every kind that does not start with a digit (`'user'`, `'member'`). */
function checkType(recipient: AnyRecipient): void {
  if (typeof recipient.type !== 'string')
    throw new NotificationError(
      `A recipient's type is a string — the kind of recipient, e.g. 'user' — not ${typeof recipient.type}.`,
    );
}

function iso(value: string | Date | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}
