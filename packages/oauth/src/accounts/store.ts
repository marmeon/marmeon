import { Clock, err, inTransaction, ok, type Result } from '@marmeon/core';
import {
  Connections,
  isUniqueViolation,
  secret,
  uniqueViolationColumns,
  type Generated,
  type RowOf,
  type Secret,
} from '@marmeon/database';
import { DecryptError, Encrypter } from '@marmeon/encryption';
import { withCode } from '@marmeon/core/internal';
import { retryDeadlock } from '@marmeon/database/internal';
import type { AuthUserId } from '@marmeon/auth';
import { StoreTableCheck } from '@marmeon/auth/internal';
import { OAuthSetupError } from '../config.ts';
import type { OAuthTokens, SocialUser } from '../definition.ts';
import { SocialAccountsConfig } from './config.ts';

/** The table the app's migration creates — see {@link SocialAccountTable}. */
export const SOCIAL_ACCOUNTS_TABLE = 'social_accounts';

/**
 * The columns {@link SocialAccountStore} needs on `social_accounts`. The tokens are secret columns that hold ciphertext, and only
 * when `OAUTH_STORE_TOKENS` is on. See docs/oauth.md#storing-tokens.
 */
export interface SocialAccountTable {
  id: Generated<number>;
  user_id: number | string;
  provider: string;
  provider_id: string;
  email: string | null;
  nickname: string | null;
  access_token: Secret<string | null>;
  refresh_token: Secret<string | null>;
  token_expires_at: string | Date | null;
  scopes: string | null;
  last_used_at: string | Date | null;
  created_at: Generated<string | Date>;
  updated_at: Generated<string | Date>;
}

/** The columns readiness waits for on `social_accounts`. */
export const SOCIAL_ACCOUNT_COLUMNS = [
  'id',
  'user_id',
  'provider',
  'provider_id',
  'email',
  'nickname',
  'access_token',
  'refresh_token',
  'token_expires_at',
  'scopes',
  'last_used_at',
  'created_at',
  'updated_at',
] as const satisfies readonly (keyof SocialAccountTable)[];

/** The longest `provider_id` the table holds: the limit of an OpenID Connect `sub`. A longer one is refused, never cut. */
const PROVIDER_ID_MAX = 255;

type Tables = { [SOCIAL_ACCOUNTS_TABLE]: SocialAccountTable };

/** A linked account. The tokens are not part of it: {@link SocialAccountStore.tokens} reads them. */
export interface SocialAccountRecord {
  readonly id: number;
  readonly userId: AuthUserId;
  readonly provider: string;
  /** The provider's identifier of the account, never the e-mail address. */
  readonly providerId: string;
  /** The address the provider reported at the last sign-in; it identifies nobody. */
  readonly email: string | null;
  readonly nickname: string | null;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
}

/** Whether a row read from `social_accounts` is the account `provider` / `providerId` names, compared byte by byte: a collation that folds case or accents, or a loose comparison of the database, may hand back another account's row. */
function isAccount(row: { provider: unknown; provider_id: unknown }, provider: string, providerId: string): boolean {
  return row.provider === provider && typeof row.provider_id === 'string' && row.provider_id === providerId;
}

/** Whether a row belongs to `userId`, compared as text: MySQL matches `'05'` and `'5abc'` to user 5 in a numeric column, so every row read by user is checked again here. */
const ownedBy = (row: { user_id: unknown }, userId: AuthUserId): boolean => String(row.user_id) === String(userId);

/**
 * The rows the database matched by `userId`, every one of them checked with {@link ownedBy}. A row the database matched that is not
 * the user's means the id is in another form than the column stores it (`'05'` for a number, an upper-case uuid): a setup error (A10),
 * never an empty answer, which a deletion would take for "nothing to do". The message names the method and the type of the id, never a row.
 */
function ownRows<R extends { user_id: unknown }>(rows: readonly R[], userId: AuthUserId, method: string): readonly R[] {
  if (rows.every((row) => ownedBy(row, userId))) return rows;
  throw new OAuthSetupError(
    withCode(
      'A10',
      `SocialAccountStore.${method}() was given a user id (a ${typeof userId}) that matched accounts whose user id is not exactly it: it is not in the form the users table stores the id (a number as text with a leading zero, a uuid in another case on a uuid column). Nothing was read or changed. Pass the id the way the user object and auth.id() carry it; an id that the database matches to no row at all reads as no accounts, so what your UserProvider and SocialUserProvider hand out has to be the stored form. See docs/oauth.md#storing-tokens.`,
    ),
  );
}

function recordOf(row: RowOf<SocialAccountTable>): SocialAccountRecord {
  return {
    id: Number(row.id),
    userId: row.user_id as AuthUserId,
    provider: row.provider,
    providerId: row.provider_id,
    email: row.email,
    nickname: row.nickname,
    createdAt: new Date(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at),
  };
}

/** A provider account is named by a provider and an id: both non-empty strings, the id well-formed (no lone surrogate) and of at most 255 characters. Anything else is a bug of the caller. */
function checkName(provider: unknown, providerId: unknown): void {
  if (typeof provider !== 'string' || provider === '')
    throw new TypeError('A social account needs a provider name: a non-empty string.');
  if (typeof providerId !== 'string' || providerId === '')
    throw new TypeError("A social account needs the provider's id of it: a non-empty string.");
  if (!providerId.isWellFormed())
    throw new TypeError(
      "The provider's id of a social account must be well-formed text: this one holds a lone surrogate, which no database stores as it is.",
    );
  if (providerId.length > PROVIDER_ID_MAX)
    throw new TypeError(
      `The provider's id of a social account is at most ${PROVIDER_ID_MAX} characters; this one has ${providerId.length}.`,
    );
}

/**
 * Binds a token to its row: a ciphertext copied into another account's row does not decrypt there. `kind` keeps the access token
 * from standing in for the refresh token.
 */
const contextOf = (provider: string, providerId: string, kind: 'access_token' | 'refresh_token') =>
  `social_accounts:${provider}:${providerId}:${kind}`;

/**
 * The accounts people link and sign in with, on the app's `social_accounts` table. A provider account belongs to one user and is never
 * moved to another: nothing here updates `user_id`. On MySQL every call but `removeAll()` first checks, once, that the table exists, is InnoDB and has a unique key on `id`,
 * (`provider`, `provider_id`) and (`user_id`, `provider`), and refuses with D6 otherwise (docs/oauth.md#mysql). See docs/oauth.md#storing-tokens.
 */
export class SocialAccountStore {
  readonly #connections: Connections;
  readonly #clock: Clock;
  readonly #encrypter: Encrypter;
  readonly #config: SocialAccountsConfig;
  readonly #tables: StoreTableCheck;

  /** @internal Built by the container. */
  constructor(connections: Connections, clock: Clock, encrypter: Encrypter, config: SocialAccountsConfig) {
    this.#connections = connections;
    this.#clock = clock;
    this.#encrypter = encrypter;
    this.#config = config;
    this.#tables = new StoreTableCheck(connections, 'the social accounts store', [
      {
        table: SOCIAL_ACCOUNTS_TABLE,
        migration: 'the migration of `marmeon make:social-accounts-table`',
        unique: [
          { columns: ['id'], why: 'an account is touched and removed by its id, which must name one row' },
          { columns: ['provider', 'provider_id'], why: 'one provider account belongs to one user' },
          { columns: ['user_id', 'provider'], why: 'one user links one account per provider' },
        ],
      },
    ]);
  }

  /** @internal The check of the table, which `removeLinkById` makes before its first statement. */
  get tableCheck(): StoreTableCheck {
    return this.#tables;
  }

  /**
   * The account of this provider with this provider id, of any user, or `undefined`. Inside a transaction the account is also locked
   * (`FOR UPDATE` on its row, since the caller usually writes it next), and a row that was unlinked since the transaction's snapshot (MySQL,
   * repeatable read) is none; a link that committed since is not seen (a following `create()` answers `taken`). On Postgres, inside a
   * repeatable-read or serializable transaction, the locking read throws a serialization error (`40001`) for a row changed since the snapshot
   * (docs/oauth.md#storing-tokens). Throws a `TypeError` when the provider or the id is empty, the id is not well-formed text, or it is longer than 255 characters.
   */
  async find(provider: string, providerId: string): Promise<SocialAccountRecord | undefined> {
    checkName(provider, providerId);

    return this.#held(provider, providerId, inTransaction() ? 'row' : 'none');
  }

  /**
   * The row of exactly this provider account. At most two rows are read, and only the row that matches exactly is the answer; a row of
   * another spelling is none. `'row'` reads the id plainly and then locks that one row by its primary key, judging the locked row again:
   * no record of the (provider, provider_id) index and no gap of it is locked, so the order of locks is the one of an unlink (the row of
   * the user first, the index record when it deletes), and an absent account locks nothing. `'index'` takes a share lock through the index, for the read after
   * a unique violation: the failed insert holds a share lock on that index record already, and nothing is written after it.
   */
  async #held(provider: string, providerId: string, lock: 'none' | 'row' | 'index'): Promise<SocialAccountRecord | undefined> {
    const db = await this.#db();
    const query = db
      .selectFrom(SOCIAL_ACCOUNTS_TABLE)
      .selectAll()
      .where('provider', '=', provider)
      .where('provider_id', '=', providerId)
      .limit(2);
    const rows = await (lock === 'index' ? query.forShare() : query).execute();
    const row = rows.find((candidate) => isAccount(candidate, provider, providerId));

    if (row === undefined || lock !== 'row') return row === undefined ? undefined : recordOf(row);
    const locked = await db.selectFrom(SOCIAL_ACCOUNTS_TABLE).selectAll().where('id', '=', row.id).forUpdate().executeTakeFirst();

    return locked !== undefined && isAccount(locked, provider, providerId) ? recordOf(locked) : undefined;
  }

  /**
   * The user's accounts, oldest first. A plain read for display: inside a repeatable-read transaction it may show the snapshot, so nothing is decided on it.
   * Throws an `OAuthSetupError` (A10) when `userId` is not in the form the users table stores it and the database still matches it to the user's rows (docs/oauth.md#storing-tokens).
   */
  async forUser(userId: AuthUserId): Promise<readonly SocialAccountRecord[]> {
    const db = await this.#db();
    const rows = await db
      .selectFrom(SOCIAL_ACCOUNTS_TABLE)
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('id', 'asc')
      .execute();

    return ownRows(rows, userId, 'forUser').map(recordOf);
  }

  /**
   * Links the provider account of `user` to `userId`. `taken` when the provider account already belongs to a user (this one or another:
   * it is never moved), `provider-linked` when this user already has an account at the provider. Throws a `TypeError` when the provider or
   * the provider's id of `user` is empty, the id is not well-formed text, or it is longer than 255 characters, and a plain `Error` (rolling the
   * insert back) when the row it wrote is not the one row of its provider account: the table lacks its (provider, provider_id) unique index, or a column
   * does not store the provider ID as given (docs/oauth.md#storing-tokens). On MySQL, a deadlock inside `create()` (with a parallel `create()` or an unlink of the account) runs it again, at most three times in all, when it is called outside any transaction; inside one (yours, or one that `link()` or the sign-in opens) the deadlock goes to the caller, and only `link()`'s claim runs itself again.
   */
  async create(
    userId: AuthUserId,
    user: SocialUser,
  ): Promise<Result<SocialAccountRecord, { kind: 'taken' } | { kind: 'provider-linked' }>> {
    checkName(user.provider, user.id);
    const db = await this.#db();
    const now = this.#now();
    const values = {
      user_id: userId,
      provider: user.provider,
      provider_id: user.id,
      email: user.email,
      nickname: user.nickname,
      ...(await this.#tokenColumns(user)),
      refresh_token: await this.#refreshToken(user),
      last_used_at: now,
      created_at: now,
      updated_at: now,
    };
    // One transaction around the insert and the read-back: the row lock of the insert covers the read, and a caller outside a transaction never
    // sees a committed row it cannot read back. The insert is a plain one in a transaction of its own (a savepoint inside the caller's):
    // a failed statement does not end the caller's transaction, and no key of the table has to be known, so this works on a connection with
    // `managed: false` and on MySQL, which has no `RETURNING`.
    // Parallel creates of one account whose row was deleted or whose insert was rolled back a moment ago each take a share lock on that index position and then wait for
    // the exclusive one: InnoDB picks one as the victim. Where the store owns the transaction the create runs again; inside one of the app it cannot, the whole transaction is gone.
    const create = (): Promise<Result<SocialAccountRecord, { kind: 'taken' } | { kind: 'provider-linked' }>> =>
      this.#connections.transaction(async () => {
        try {
          await this.#connections.transaction(async () => {
            await db.insertInto(SOCIAL_ACCOUNTS_TABLE).values(values).execute();
          });
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          // `provider_id` among the columns of the index that held means the provider account is taken. Any other answer is read back: a row
          // that breaks both indexes (the user links the same account twice) is reported on either, and the account being held decides. The
          // read locks: in a repeatable-read transaction of the caller a plain read would answer from a snapshot older than the row that won.
          const taken =
            uniqueViolationColumns(error).includes('provider_id') ||
            (await this.#held(user.provider, user.id, 'index')) !== undefined;

          return err({ kind: taken ? ('taken' as const) : ('provider-linked' as const) });
        }

        // A plain read: the insert holds the lock of its row, and a locking scan would reach the delete-marked records next to it, which a waiting
        // insert of another transaction has share-locked (a deadlock). Two rows at most: the row just written is the only one that matches exactly. A second one (a table without the (provider, provider_id)
        // unique index, or a column that does not store the provider id as given) throws, and the insert is rolled back with it.
        const rows = await db
          .selectFrom(SOCIAL_ACCOUNTS_TABLE)
          .selectAll()
          .where('provider', '=', user.provider)
          .where('provider_id', '=', user.id)
          .limit(2)
          .execute();
        const exact = rows.filter((row) => isAccount(row, user.provider, user.id));

        if (exact.length !== 1) {
          throw new Error(
            'The social account that was just inserted is not the one row of its provider account: the table lacks its (provider, provider_id) unique index, or a column does not store the provider ID as given. See docs/oauth.md#storing-tokens.',
          );
        }

        return ok(recordOf(exact[0]!));
      });

    return this.#connections.inTransaction() ? create() : retryDeadlock(create);
  }

  /**
   * Notes a sign-in at account `id`: the address and nickname as the provider reports them now, the time, and the tokens when they are
   * stored — and cleared when `OAUTH_STORE_TOKENS` is off, so turning it off does not leave old tokens behind. A provider that sends no
   * refresh token on a later sign-in keeps the one stored, sealed again with the current key (so a key that left `APP_PREVIOUS_KEYS`
   * does not strand it). One that no key decrypts stays as it is until the provider sends a new one or the key is listed again, and
   * `touch` does not throw for it. The stored token is read and written in one transaction, so a parallel sign-in that brings a new
   * refresh token is not overwritten. Resolves with `false` and writes nothing when no row `id` belongs to the provider account of
   * `user` (the account was unlinked, or `user` is another one). Throws a `TypeError` like {@link create}.
   */
  async touch(id: number, user: SocialUser): Promise<boolean> {
    checkName(user.provider, user.id);
    const db = await this.#db();
    const now = this.#now();
    const keeping = this.#config.storeTokens && user.tokens.refreshToken === undefined;
    const tokenColumns = await this.#tokenColumns(user);

    // The row is read under its lock and judged here, then written by its own id: a database that equates two provider ids never lets the
    // write reach the row of another account, and a parallel sign-in that brings a new refresh token is not overwritten.
    return this.#connections.transaction(async () => {
      const row = await db
        .selectFrom(SOCIAL_ACCOUNTS_TABLE)
        .select((eb) => ['id', 'provider', 'provider_id', secret(eb, 'refresh_token')])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();

      if (row === undefined || Number(row.id) !== id || !isAccount(row, user.provider, user.id)) return false;
      const refresh = keeping
        ? await this.#resealedRefreshToken(row.refresh_token, user)
        : { refresh_token: await this.#refreshToken(user) };

      await db
        .updateTable(SOCIAL_ACCOUNTS_TABLE)
        .set({ email: user.email, nickname: user.nickname, ...tokenColumns, ...refresh, last_used_at: now, updated_at: now })
        .where('id', '=', row.id)
        .execute();

      return true;
    });
  }

  /**
   * Unlinks the user's account at `provider`: `not-found` when there is none, `last-method` when `otherMethod` says the user could not
   * sign in without it. `otherMethod` is always asked, inside the transaction after the account is deleted, with the user's remaining
   * accounts (none when it was the last one), so the caller decides what counts as a way in: a password, a passkey that is not
   * suspended (`TwoFactorState.factors()` counts a suspended one too), an account at a provider that is still active. `false` rolls the delete back; so does an `otherMethod` that throws.
   *
   * The user's rows are locked first, so two removals at once cannot both see another account still there. `otherMethod` reads a password
   * or a passkey outside that lock: removing or suspending a passkey at the same moment is a limit, and the password reset remains the way back in. Throws an
   * `OAuthSetupError` (A10), and deletes nothing, when `userId` is not in the form the users table stores it and the database still matches it to the user's rows (docs/oauth.md#storing-tokens).
   */
  async remove(
    userId: AuthUserId,
    provider: string,
    otherMethod: (remaining: readonly SocialAccountRecord[]) => Promise<boolean>,
  ): Promise<Result<SocialAccountRecord, { kind: 'not-found' } | { kind: 'last-method' }>> {
    const db = await this.#db();

    return this.#connections.transaction(async () => {
      // A covering read through the (user_id, provider) index, in provider order, so that every driver and plan locks a user's rows in one
      // order: provider order (on MySQL the index entry, then the row). A read of whole rows can become a table scan on MySQL (the row first, and other users' rows
      // locked), `ORDER BY id` lets MySQL scan the primary key, and without an order Postgres locks in scan order.
      const keys = ownRows(
        await db
          .selectFrom(SOCIAL_ACCOUNTS_TABLE)
          .select(['id', 'user_id'])
          .where('user_id', '=', userId)
          .orderBy('provider', 'asc')
          .forUpdate()
          .execute(),
        userId,
        'remove',
      );
      const rows = [];

      // Each whole row is read with a lock, not plainly: under repeatable read a plain read gives the transaction's snapshot, not the row as
      // it stands now.
      for (const key of keys) {
        const found = await db
          .selectFrom(SOCIAL_ACCOUNTS_TABLE)
          .selectAll()
          .where('id', '=', key.id)
          .forUpdate()
          .executeTakeFirst();

        if (found !== undefined && String(found.user_id) === String(key.user_id)) rows.push(found);
      }

      const locked = rows.toSorted((a, b) => Number(a.id) - Number(b.id));
      const row = locked.find((candidate) => candidate.provider === provider);

      if (row === undefined) return err({ kind: 'not-found' as const });
      await db.deleteFrom(SOCIAL_ACCOUNTS_TABLE).where('id', '=', row.id).execute();
      const remaining = locked.filter((candidate) => candidate !== row).map(recordOf);

      if (!(await otherMethod(remaining))) return err({ kind: 'last-method' as const }); // an err rolls the delete back

      return ok(recordOf(row));
    });
  }

  /**
   * Deletes every account of the user, whatever it is worth as a way in. It joins the transaction it is called in: the password reset of
   * an account with an unconfirmed address and `AccountSessions.forget()` call it in their own. Resolves with how many rows went. Throws an `OAuthSetupError` (A10), and
   * deletes nothing, when `userId` is not in the form the users table stores it and the database still matches it to the user's rows (a
   * number as text with a leading zero): a reset or a `forget()` that could not take the links away does not go through. A form it matches to no row reads as
   * no accounts, so the ids your providers hand out must be the stored form (docs/oauth.md#storing-tokens). It does not check the table first (see {@link SocialAccountStore}).
   */
  async removeAll(userId: AuthUserId): Promise<number> {
    const db = this.#withoutCheck();

    return this.#connections.transaction(async () => {
      const rows = await db
        .selectFrom(SOCIAL_ACCOUNTS_TABLE)
        .select(['id', 'user_id'])
        .where('user_id', '=', userId)
        .orderBy('provider', 'asc') // the order of remove()'s lock
        .forUpdate()
        .execute();
      const owned = ownRows(rows, userId, 'removeAll');
      let deleted = 0;

      // Each row goes by its id, in the order of the lock. On MySQL a delete of `id in (…)` can scan the whole table when the user owns most of it, and then locks every
      // row of other users and the end of the table until the commit: that matters in a transaction of the app that wraps the call, as the reset's own runs at READ COMMITTED.
      // Even by id, a transaction of the app at REPEATABLE READ or SERIALIZABLE keeps the gaps of the `(user_id, provider)` index around the user's entries locked until its commit.
      for (const row of owned) {
        const result = await db
          .deleteFrom(SOCIAL_ACCOUNTS_TABLE)
          .where('id', '=', row.id)
          .where('user_id', '=', userId)
          .executeTakeFirst();

        deleted += Number(result.numDeletedRows);
      }

      return deleted;
    });
  }

  /**
   * The stored tokens of the user's account at `provider`, decrypted; `undefined` when there are none: `OAUTH_STORE_TOKENS` is off (nothing
   * is read then), or the account has no tokens. Throws an `OAuthSetupError` (A10) when `userId` is not in the form the users table stores it and the database still matches it to the user's rows (docs/oauth.md#storing-tokens). Throws `DecryptError` when a token does not decrypt: it was moved to another row, or
   * its key is no longer in `APP_PREVIOUS_KEYS`. Inside a transaction the row is read under a share lock only: do not write it after in the same transaction. On Postgres, inside a repeatable-read or serializable transaction, a locking read throws a serialization error (`40001`) for a row changed since the snapshot (docs/oauth.md#storing-tokens). See docs/oauth.md#storing-tokens.
   */
  async tokens(userId: AuthUserId, provider: string): Promise<OAuthTokens | undefined> {
    if (!this.#config.storeTokens) return undefined;
    const db = await this.#db();
    const query = db
      .selectFrom(SOCIAL_ACCOUNTS_TABLE)
      .select((eb) => [
        'user_id',
        'provider',
        'provider_id',
        secret(eb, 'access_token'),
        secret(eb, 'refresh_token'),
        'token_expires_at',
        'scopes',
      ])
      .where('user_id', '=', userId)
      .where('provider', '=', provider);
    // Inside a transaction a share lock reads the committed row, not the snapshot of a repeatable-read transaction.
    const row = await (inTransaction() ? query.forShare() : query)
      .execute()
      .then((found) => ownRows(found, userId, 'tokens').find((candidate) => candidate.provider === provider));

    if (row === undefined || row.access_token === null) return undefined;
    const refreshToken =
      row.refresh_token === null
        ? undefined
        : await this.#encrypter.decrypt(row.refresh_token, contextOf(row.provider, row.provider_id, 'refresh_token'));

    return {
      accessToken: await this.#encrypter.decrypt(row.access_token, contextOf(row.provider, row.provider_id, 'access_token')),
      ...(refreshToken === undefined ? {} : { refreshToken }),
      ...(row.token_expires_at === null ? {} : { expiresAt: new Date(row.token_expires_at).getTime() }),
      scopes: row.scopes === null || row.scopes === '' ? [] : row.scopes.split(' '),
    };
  }

  /** The token columns to write besides the refresh token: encrypted and bound to the row with `OAUTH_STORE_TOKENS`, `NULL` without it. */
  async #tokenColumns(user: SocialUser) {
    if (!this.#config.storeTokens) return { access_token: null, token_expires_at: null, scopes: null };
    const { tokens } = user;

    return {
      access_token: await this.#encrypter.encrypt(tokens.accessToken, contextOf(user.provider, user.id, 'access_token')),
      token_expires_at: tokens.expiresAt === undefined ? null : new Date(tokens.expiresAt),
      scopes: tokens.scopes.join(' '),
    };
  }

  /**
   * The column to write for the stored refresh token `stored`, read under the lock of its row: it decrypted and sealed again with the
   * current key under the same context, `NULL` when there is none, nothing at all when it does not decrypt, so the column stays as it
   * is and an operator can list the key again.
   */
  async #resealedRefreshToken(
    stored: string | null,
    user: SocialUser,
  ): Promise<{ refresh_token: string | null } | Record<string, never>> {
    if (stored === null) return { refresh_token: null };
    const context = contextOf(user.provider, user.id, 'refresh_token');

    try {
      return { refresh_token: await this.#encrypter.encrypt(await this.#encrypter.decrypt(stored, context), context) };
    } catch (error) {
      if (error instanceof DecryptError) return {};
      throw error;
    }
  }

  /** The encrypted refresh token to write, `NULL` without one or without `OAUTH_STORE_TOKENS`. */
  async #refreshToken(user: SocialUser): Promise<string | null> {
    const token = user.tokens.refreshToken;

    return !this.#config.storeTokens || token === undefined
      ? null
      : this.#encrypter.encrypt(token, contextOf(user.provider, user.id, 'refresh_token'));
  }

  #now(): Date {
    return new Date(this.#clock.now());
  }

  /** The connection of a call that only removes what is stored (`removeAll()`, the reset of an account with an unconfirmed address), which the table check does not gate. */
  #withoutCheck() {
    return this.#connections.get<Tables>();
  }

  async #db() {
    const db = this.#withoutCheck();

    await this.#tables.pass();

    return db;
  }
}

/**
 * Deletes the row `id` of `userId` at `provider` and nothing else, whatever it is worth as a way in: for taking out a link that was just written and
 * must not stay (the session that wrote it ended). Unlike `SocialAccountStore.remove()` it looks for no other way in. Resolves with
 * whether a row went (`false`: there is none of that id for that user at that provider). It locks the row through the user's index entry of the provider, in the order of `remove()`. Throws an `OAuthSetupError` (A10), deleting nothing, when the row is not `userId`'s because the id is
 * not in the form the column stores it and the database still matches it to the user's rows (docs/oauth.md#storing-tokens). `check` is the store's table check, passed before the first statement. Not part of the store's API; its callers are `SocialAccounts.link()` and the sign-in that links by address (the account is gone or lost the address).
 */
export async function removeLinkById(
  connections: Connections,
  userId: AuthUserId,
  id: number,
  provider: string,
  check: StoreTableCheck,
): Promise<boolean> {
  await check.pass();

  return connections.transaction(async () => {
    const db = connections.get<Tables>();
    const row = await db
      .selectFrom(SOCIAL_ACCOUNTS_TABLE)
      .select(['id', 'user_id'])
      .where('user_id', '=', userId)
      .where('provider', '=', provider)
      .forUpdate()
      .executeTakeFirst();

    if (row === undefined || Number(row.id) !== id) return false;
    // The database matched the row by `userId` and it is not exactly that user's: the id is not in the form the column stores it, and the link would stay (A10).
    ownRows([row], userId, 'removeLinkById');
    const result = await db.deleteFrom(SOCIAL_ACCOUNTS_TABLE).where('id', '=', row.id).executeTakeFirst();

    return result.numDeletedRows > 0n;
  });
}
