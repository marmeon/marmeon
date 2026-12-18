import { createHash, randomBytes } from 'node:crypto';
import { Clock, ContainerError } from '@marmeon/core';
import { Connections, isUniqueViolation, secretEquals, sql, type Secret } from '@marmeon/database';
import { mysqlTransaction, onMysql, textKey } from './mysql.ts';
import { KIT_MIGRATION, StoreTableCheck, storeDatabase } from './store-drivers.ts';
import { assertTableName } from './table-names.ts';
import type { AuthUserId } from './user.ts';
import { withCode } from '@marmeon/core/internal';

/** The table the app's migration creates — see {@link EmailChangeTable}. */
export const EMAIL_CHANGES_TABLE = 'email_changes';

/**
 * The columns {@link DatabaseEmailChanges} needs: one row per account that has asked for a new address and not yet confirmed it. The
 * address in `email` is not the account's and signs nobody in; it lives here, not on `users`, so that no other module reads an address
 * its owner has not confirmed. The link's token is kept only as its SHA-256, a `secret()` column.
 */
export interface EmailChangeTable {
  user_id: number | string;
  email: string;
  token_hash: Secret<string>;
  /** The session key of the account when the change was asked for; the link works only while the account still holds it. */
  session_key: Secret<string | null>;
  expires_at: string | Date;
  created_at: string | Date;
}

/** The columns readiness waits for on `email_changes`. */
export const EMAIL_CHANGE_COLUMNS = [
  'user_id',
  'email',
  'token_hash',
  'session_key',
  'expires_at',
  'created_at',
] as const satisfies readonly (keyof EmailChangeTable)[];

/**
 * Changes of address that wait for their link: one per account, stored only as SHA-256 of the token (256 random bits need no slow hash),
 * used once, valid until they expire.
 *
 * Your own store extends this class and implements every method; none has a default, and a member added later has one only if it is
 * not security-relevant. See `docs/authentication.md#your-own-stores`.
 */
export abstract class EmailChangeStore {
  /** A mark without meaning: only a subclass fits the type, so a store that merely `implements` this contract does not compile. */
  readonly #contract = true;

  /** Refuses to be built itself: the container builds an unbound abstract key as an empty object, which would fail much later. */
  constructor() {
    if (new.target === EmailChangeStore)
      throw new ContainerError(
        withCode('K1', `EmailChangeStore is abstract: bind a store with container.singleton(EmailChangeStore, YourStore).`),
        { reason: 'unbound', key: 'EmailChangeStore', path: [] },
      );
  }

  /**
   * Remembers that the account `userId` wants `email`, and returns the token for the link (32 random bytes, base64url). `sessionKey` is the
   * session key of the account that the asking session was checked against (a signed-in session always has one; `null` is stored only for an account that has no key, and that change never applies): the change is stored only while
   * that key is still the account's, in one statement — a request that runs next to a new password or the end of the sessions cannot leave a
   * change behind. Answers `undefined`, storing nothing, when the key has changed. Replaces an older change of the account in the same
   * statement, so that two requests at once leave one change and the link of the older one dead. Only the SHA-256 of the token is stored.
   */
  abstract create(userId: AuthUserId, email: string, expiresAt: Date, sessionKey: string | null): Promise<string | undefined>;
  /** When the change expires, as long as `token` is the token of exactly this change of `userId` to `email` and has not expired; otherwise `undefined`. */
  abstract pending(userId: AuthUserId, email: string, token: string): Promise<Date | undefined>;
  /**
   * The address and expiry of the change `userId` has waiting, as long as it has not expired and the account still holds the session key it
   * was asked under (the same bindings as {@link pending}); otherwise `undefined`. It names no token: it tells what is waiting, not whether a
   * link is right. For a page that shows it and for a repeated request for the same address.
   */
  abstract waiting(userId: AuthUserId): Promise<{ readonly email: string; readonly expiresAt: Date } | undefined>;
  /**
   * Uses the change up and returns its address: only if `token` belongs to the change of `userId` and `now` is before its expiry. One
   * atomic step — of two requests with the same link at once, one gets the address and the other `undefined` — and `undefined` for a
   * malformed, unknown, foreign, used and expired token alike.
   */
  abstract claim(userId: AuthUserId, token: string, now: Date): Promise<string | undefined>;
  /** Drops the change of `userId`, if any — a new password, a reset and the end of its sessions do (a link a thief asked for must not outlive them). */
  abstract forget(userId: AuthUserId): Promise<void>;
  /** Deletes every change that expired by `now` — links nobody used (`marmeon auth:prune-tokens`). How many. */
  abstract prune(now: Date): Promise<number>;
  /** Deletes every change, valid or not (`AccountSessions.endEveryone()`): a link that was mailed before a leak must not work after it. How many. */
  abstract forgetEveryone(): Promise<number>;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The default {@link EmailChangeStore}, on the app's `email_changes` table. On MySQL an address that is not a string throws a `TypeError`: see `docs/authentication.md#mysql`. */
export class DatabaseEmailChanges extends EmailChangeStore {
  readonly #connections: Connections;
  readonly #clock: Clock;
  readonly #users: string;
  readonly #tables: StoreTableCheck;

  /** `usersTable`: the table with the accounts' `id` and `session_key` columns (default `users`, a plain lower-case name). */
  constructor(connections: Connections, clock: Clock, options: { readonly usersTable?: string } = {}) {
    super();
    const usersTable = options.usersTable ?? 'users';

    assertTableName('DatabaseEmailChanges', usersTable);
    this.#connections = connections;
    this.#clock = clock;
    this.#users = usersTable;
    this.#tables = new StoreTableCheck(connections, 'the email-change store', [
      {
        table: EMAIL_CHANGES_TABLE,
        migration: KIT_MIGRATION,
        unique: [{ columns: ['user_id'], why: 'an account has one pending change, and a second request replaces it' }],
      },
    ]);
  }

  async create(userId: AuthUserId, email: string, expiresAt: Date, sessionKey: string | null): Promise<string | undefined> {
    textKey(this.#connections, email, 'The address of a change');
    const value = randomBytes(32).toString('base64url');
    const id = userId as string | number;
    const keyIs = sessionKey === null ? sql`session_key is null` : sql`session_key = ${sessionKey}`;

    if (onMysql(this.#connections)) return this.#createOnMysql(id, email, expiresAt, keyIs, value);
    // The statement of the other drivers: checked in the statement that writes. A new password that lands meanwhile cannot make this a lasting change: `claim()` and `pending()`
    // compare the key kept in the row with the account's, so a change stored next to a key that is gone is dead. No row lock on the account: it would
    // wait for the password's transaction, which deletes the change first and writes the account second.
    const result = await sql`
      insert into ${sql.id(EMAIL_CHANGES_TABLE)} (user_id, email, token_hash, session_key, expires_at, created_at)
      select ${id}, ${email}, ${sha256(value)}, session_key, ${expiresAt}, ${new Date(this.#clock.now())}
      from ${sql.id(this.#users)} where id = ${id} and ${keyIs}
      on conflict (user_id) do update set email = excluded.email, token_hash = excluded.token_hash, session_key = excluded.session_key, expires_at = excluded.expires_at, created_at = excluded.created_at`.execute(
      await this.#db(),
    );

    return Number(result.numAffectedRows ?? 0) > 0 ? value : undefined;
  }

  async pending(userId: AuthUserId, email: string, value: string): Promise<Date | undefined> {
    if (!TOKEN.test(value)) return undefined; // malformed: no query
    textKey(this.#connections, email, 'The address of a change');
    const row = await (
      await this.#db()
    )
      .selectFrom(EMAIL_CHANGES_TABLE)
      .select('expires_at')
      .where('user_id', '=', userId as string | number)
      .where('email', '=', email)
      .where((eb) => secretEquals(eb, 'token_hash', sha256(value)))
      .where(this.#keyHolds(userId as string | number))
      .where('expires_at', '>', new Date(this.#clock.now()))
      .executeTakeFirst();

    return row ? new Date(row.expires_at) : undefined;
  }

  async waiting(userId: AuthUserId): Promise<{ readonly email: string; readonly expiresAt: Date } | undefined> {
    const row = await (
      await this.#db()
    )
      .selectFrom(EMAIL_CHANGES_TABLE)
      .select(['email', 'expires_at'])
      .where('user_id', '=', userId as string | number)
      .where(this.#keyHolds(userId as string | number))
      .where('expires_at', '>', new Date(this.#clock.now()))
      .executeTakeFirst();

    return row ? { email: row.email, expiresAt: new Date(row.expires_at) } : undefined;
  }

  async claim(userId: AuthUserId, value: string, now: Date): Promise<string | undefined> {
    if (!TOKEN.test(value)) return undefined; // malformed: no query
    if (onMysql(this.#connections)) return this.#claimOnMysql(userId as string | number, value, now);
    // One statement decides: the row of this account, with this token, not expired — and it is gone with the answer.
    const row = await (
      await this.#db()
    )
      .deleteFrom(EMAIL_CHANGES_TABLE)
      .where('user_id', '=', userId as string | number)
      .where((eb) => secretEquals(eb, 'token_hash', sha256(value)))
      .where(this.#keyHolds(userId as string | number))
      .where('expires_at', '>', now)
      .returning('email')
      .executeTakeFirst();

    return row?.email;
  }

  async forget(userId: AuthUserId): Promise<void> {
    await this.#withoutCheck()
      .deleteFrom(EMAIL_CHANGES_TABLE)
      .where('user_id', '=', userId as string | number)
      .execute();
  }

  async prune(now: Date): Promise<number> {
    return Number(
      (await this.#withoutCheck().deleteFrom(EMAIL_CHANGES_TABLE).where('expires_at', '<=', now).executeTakeFirst())
        .numDeletedRows,
    );
  }

  async forgetEveryone(): Promise<number> {
    return Number((await this.#withoutCheck().deleteFrom(EMAIL_CHANGES_TABLE).executeTakeFirst()).numDeletedRows);
  }

  /**
   * MySQL: the same change, in one transaction at READ COMMITTED. The account's row of `email_changes` is locked first (`select … for update`, which makes
   * two requests for one account follow each other when a row exists), then the account is read: a plain `insert … select` when there was no row, an `update` when there was one, and the
   * key check (`where` of the select, `exists` of the update) is part of the statement that writes, so a key that has changed writes nothing. Called from `EmailChange.request()`, the claim
   * has already locked the account's row in `users` before this locks `email_changes`; a new password takes them the other way round (`email_changes`, then `users`), so the two
   * can deadlock, on Postgres too, and neither retries (see docs/authentication.md#mysql). There is no `on duplicate key update`: it acts on any unique key of the table and would rewrite another account's row.
   * What this call wrote is read back by the account and the hash of its own token. Two requests for an account without a row both insert: the second one fails with a
   * duplicate key, and the whole transaction runs again, three attempts in all. Each attempt is a transaction of its own, or a savepoint inside the app's, which a failed
   * attempt rolls back to, so the retry also holds when `create` runs inside another transaction.
   */
  async #createOnMysql(
    id: string | number,
    email: string,
    expiresAt: Date,
    keyIs: ReturnType<typeof sql>,
    value: string,
  ): Promise<string | undefined> {
    const db = await this.#db();
    const hash = sha256(value);
    const users = sql.id(this.#users);
    const now = new Date(this.#clock.now());
    const attempt = () =>
      mysqlTransaction(this.#connections, async () => {
        const held = await db
          .selectFrom(EMAIL_CHANGES_TABLE)
          .select('user_id')
          .where('user_id', '=', id)
          .forUpdate()
          .executeTakeFirst();

        if (held === undefined) {
          await sql`
            insert into ${sql.id(EMAIL_CHANGES_TABLE)} (user_id, email, token_hash, session_key, expires_at, created_at)
            select ${id}, ${email}, ${hash}, session_key, ${expiresAt}, ${now} from ${users} where id = ${id} and ${keyIs}`.execute(
            db,
          );
        } else {
          await sql`
            update ${sql.id(EMAIL_CHANGES_TABLE)}
            set email = ${email}, token_hash = ${hash}, session_key = (select ${users}.session_key from ${users} where ${users}.id = ${id}), expires_at = ${expiresAt}, created_at = ${now}
            where user_id = ${id} and exists (select 1 from ${users} where id = ${id} and ${keyIs})`.execute(db);
        }

        const written = await db
          .selectFrom(EMAIL_CHANGES_TABLE)
          .select('user_id')
          .where('user_id', '=', id)
          .where((eb) => secretEquals(eb, 'token_hash', hash))
          .executeTakeFirst();

        return written === undefined ? undefined : value;
      });

    for (let tries = 1; ; tries++) {
      try {
        return await attempt();
      } catch (error) {
        if (!isUniqueViolation(error) || tries >= 3) throw error;
      }
    }
  }

  /**
   * MySQL: the change is read with a lock (`for update`, which reads what is committed now at any isolation level) and the account's key is read under a
   * share lock in the same statement, then the locked row is deleted by its token. A request with the same link that comes second waits for the first one's
   * commit and finds no row. The share lock on the account comes after the lock on the change, the order in which a new password takes them.
   */
  async #claimOnMysql(id: string | number, value: string, now: Date): Promise<string | undefined> {
    const db = await this.#db();
    const hash = sha256(value);

    return mysqlTransaction(this.#connections, async () => {
      const row = await db
        .selectFrom(EMAIL_CHANGES_TABLE)
        .select('email')
        .where('user_id', '=', id)
        .where((eb) => secretEquals(eb, 'token_hash', hash))
        .where(this.#keyHolds(id, true))
        .where('expires_at', '>', now)
        .forUpdate(EMAIL_CHANGES_TABLE)
        .executeTakeFirst();

      if (row === undefined) return undefined;
      await db
        .deleteFrom(EMAIL_CHANGES_TABLE)
        .where('user_id', '=', id)
        .where((eb) => secretEquals(eb, 'token_hash', hash))
        .execute();

      return row.email;
    });
  }

  /**
   * The account still holds the session key the change was asked under — the boundary that ends a link when the key is replaced by
   * anything (a sign-out of the other devices, a removed passkey), whether or not it called `forget()`. Compared in the statement that
   * deletes. SQL equality is never true for NULL, on any dialect: a change asked under no key holds nothing, so it cannot apply to an
   * account that has none, such as a new account with the id of a deleted one.
   */
  #keyHolds(id: string | number, locking = false) {
    const users = sql.id(this.#users);
    // MySQL, in a statement that locks: the account is read under a share lock too, since a plain read in a subquery sees the snapshot of the transaction's first read.
    const share = locking ? sql` for share` : sql``;
    const account = sql`(select ${users}.session_key from ${users} where ${users}.id = ${id}${share})`;

    // An account that is gone holds no key.
    return sql<boolean>`(exists (select 1 from ${users} where ${users}.id = ${id}${share}) and ${sql.ref('session_key')} = ${account})`;
  }

  /** The connection of a call that only removes what is stored (a row, or a remember-me token), which the table check never gates: a table it refuses must still let a password change, an account deletion and a sign-out end what is stored. */
  #withoutCheck() {
    return storeDatabase<{ [EMAIL_CHANGES_TABLE]: EmailChangeTable }>(this.#connections, 'The email-change store');
  }

  async #db() {
    const db = this.#withoutCheck();

    await this.#tables.pass();

    return db;
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
