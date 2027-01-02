import { Clock } from '@marmeon/core';
import {
  Connections,
  isUniqueViolation,
  secret,
  secretEquals,
  sql,
  type Connection,
  type Generated,
  type Secret,
} from '@marmeon/database';
import { mysqlTransaction, onMysql } from '../mysql.ts';
import { CUSTOM_TABLE_MIGRATION, KIT_MIGRATION, StoreTableCheck, storeDatabase } from '../store-drivers.ts';
import { assertTableName } from '../table-names.ts';
import type { AuthUserId } from '../user.ts';
import { TwoFactorState, type SecondFactor } from './state.ts';

/** The tables the app's migration creates (`make:auth` writes them) — see {@link TwoFactorTable} and {@link RecoveryCodeTable}. */
export const TWO_FACTOR_TABLE = 'two_factor_authentications';
export const RECOVERY_CODES_TABLE = 'two_factor_recovery_codes';

/** The columns {@link TwoFactorStore} needs on `two_factor_authentications`: the secret is encrypted, `confirmed_at` is `null` while setup is unfinished. */
export interface TwoFactorTable {
  id: Generated<number>;
  user_id: number | string;
  secret: Secret<string>;
  confirmed_at: string | Date | null;
  last_used_step: number | null;
  created_at: Generated<string | Date>;
  updated_at: Generated<string | Date>;
}

/** The columns readiness waits for on `two_factor_authentications`. */
export const TWO_FACTOR_COLUMNS = [
  'id',
  'user_id',
  'secret',
  'confirmed_at',
  'last_used_step',
  'created_at',
  'updated_at',
] as const satisfies readonly (keyof TwoFactorTable)[];

/** The columns it needs on `two_factor_recovery_codes`: only the hash of a code is stored. */
export interface RecoveryCodeTable {
  id: Generated<number>;
  user_id: number | string;
  code_hash: Secret<string>;
  used_at: string | Date | null;
  created_at: Generated<string | Date>;
  updated_at: Generated<string | Date>;
}

/** The columns readiness waits for on `two_factor_recovery_codes`. */
export const RECOVERY_CODE_COLUMNS = [
  'id',
  'user_id',
  'code_hash',
  'used_at',
  'created_at',
  'updated_at',
] as const satisfies readonly (keyof RecoveryCodeTable)[];

/** The class of the advisory locks under which recovery codes are replaced, and spent in a transaction of the store's own, on Postgres ("RCOV" in ASCII), in the two-`int4` form. */
const REPLACE_LOCK_CLASS = 0x52434f56;

/**
 * @internal
 * Deletes every recovery code of the account inside the caller's transaction; it opens none. `what` names the store for the error that a driver without SQL support for the stores gives.
 * It does not check the table: a caller that writes or decides has passed its store's check, and the store's own removals are not gated. The framework's flows that end factors read them first (`factors()`) and stop with D6 on a refused table.
 *
 * MySQL: at REPEATABLE READ and SERIALIZABLE, one `delete … where user_id = ?` can scan the whole table when the account owns most of it, and then locks the codes of other
 * accounts until the commit. The codes are locked with a covering read through the `(user_id, code_hash)` index, in its own order (an order by id adds a sort and can move the read to the
 * primary key), and deleted one by one by id.
 *
 * `keep`: hashes whose codes stay (MySQL only, the one driver that passes any). Throws, before it deletes, unless each of them is found.
 *
 * Postgres keeps one delete: it locks in the order of its plan, as the foreign key cascade of a deleted account does, and an order of this statement alone would differ from the
 * cascade's and could deadlock with it. SQLite keeps it too: it has one writer and no row locks.
 */
export async function deleteRecoveryCodes(
  connections: Connections,
  table: typeof RECOVERY_CODES_TABLE,
  userId: AuthUserId,
  what: string,
  keep: readonly string[] = [],
): Promise<void> {
  const db = storeDatabase<{ [RECOVERY_CODES_TABLE]: Pick<RecoveryCodeTable, 'id' | 'user_id' | 'code_hash'> }>(
    connections,
    what,
  );

  if (!onMysql(connections)) {
    // The one delete below would take the codes to keep as well.
    if (keep.length > 0) throw new Error(`${what}: recovery codes can be kept from a delete on MySQL only.`);
    await db.deleteFrom(table).where('user_id', '=', userId).execute();

    return;
  }

  const locked = await db
    .selectFrom(table)
    .select((eb) => ['id', secret(eb, 'code_hash')])
    .where('user_id', '=', userId)
    .orderBy('code_hash', 'asc')
    .forUpdate()
    .execute();
  // Filtered here: a condition on `code_hash` gives the server another plan, which can lock codes of other accounts. `String()`: a binary column reads as bytes.
  const ids = locked.filter((row) => !keep.includes(String(row.code_hash))).map((row) => row.id);

  // A kept code that does not read back would be deleted: refuse instead, and the transaction rolls back.
  if (keep.length > 0 && locked.length - ids.length !== keep.length)
    throw new Error(
      `${what}: the recovery codes do not read back as they were written, so the new codes are not stored. Make \`${table}.code_hash\` a text column of at least 64 characters.`,
    );

  for (const id of ids) await db.deleteFrom(table).where('id', '=', id).where('user_id', '=', userId).execute();
}

/** What the store keeps for an account's authenticator: the secret still encrypted (the service decrypts it). */
export interface TotpRecord {
  readonly encryptedSecret: string;
  readonly confirmed: boolean;
  readonly lastUsedStep: number | null;
}

type Tables = { [TWO_FACTOR_TABLE]: TwoFactorTable; [RECOVERY_CODES_TABLE]: RecoveryCodeTable };

/**
 * The TOTP factor and the recovery codes of an account, on the app's `two_factor_authentications` and
 * `two_factor_recovery_codes` tables. Binding it as the {@link TwoFactorState} lets accounts set a factor up.
 *
 * Replay protection lives here, in single conditional `UPDATE`s: a TOTP step and a recovery code each count at most once,
 * however many requests race for them.
 */
export class TwoFactorStore extends TwoFactorState {
  readonly #connections: Connections;
  readonly #clock: Clock;
  readonly #twoFactor: typeof TWO_FACTOR_TABLE;
  readonly #recoveryCodes: typeof RECOVERY_CODES_TABLE;
  readonly #tables: StoreTableCheck;

  /**
   * @internal Built by the container. `tables`: the tables of the factor and of the recovery codes (default `two_factor_authentications`
   * and `two_factor_recovery_codes`, plain lower-case names).
   */
  constructor(
    connections: Connections,
    clock: Clock,
    options: { readonly tables?: { readonly twoFactor?: string; readonly recoveryCodes?: string } } = {},
  ) {
    super();
    this.#connections = connections;
    this.#clock = clock;
    // The statements are typed on the default names; the names given here are checked and reach them as identifiers only.
    this.#twoFactor = assertTableName('TwoFactorStore', options.tables?.twoFactor ?? TWO_FACTOR_TABLE) as typeof TWO_FACTOR_TABLE;
    this.#recoveryCodes = assertTableName(
      'TwoFactorStore',
      options.tables?.recoveryCodes ?? RECOVERY_CODES_TABLE,
    ) as typeof RECOVERY_CODES_TABLE;
    this.#tables = new StoreTableCheck(connections, 'the two-factor store', [
      {
        table: this.#twoFactor,
        migration: this.#twoFactor === TWO_FACTOR_TABLE ? KIT_MIGRATION : CUSTOM_TABLE_MIGRATION,
        unique: [
          { columns: ['id'], why: 'a setup is replaced by its id, which must name one row' },
          { columns: ['user_id'], why: 'an account has one authenticator, and a second setup replaces an unconfirmed one' },
        ],
      },
      {
        table: this.#recoveryCodes,
        migration: this.#recoveryCodes === RECOVERY_CODES_TABLE ? KIT_MIGRATION : CUSTOM_TABLE_MIGRATION,
        unique: [{ columns: ['id'], why: 'a recovery code is deleted by its id, which must name one row' }],
      },
    ]);
  }

  /** @internal The tables the factor and the recovery codes are in; the readiness check waits for them. */
  get tables(): { readonly factor: string; readonly recoveryCodes: string } {
    return { factor: this.#twoFactor, recoveryCodes: this.#recoveryCodes };
  }

  /** `['totp']` once the authenticator is confirmed; a setup that was begun but not confirmed changes nothing about signing in. */
  async factors(userId: AuthUserId): Promise<readonly SecondFactor[]> {
    const row = await (
      await this.#db()
    )
      .selectFrom(this.#twoFactor)
      .select('id')
      .where('user_id', '=', userId)
      .where('confirmed_at', 'is not', null)
      .executeTakeFirst();

    return row === undefined ? [] : ['totp'];
  }

  async enabledSince(userId: AuthUserId): Promise<Date | undefined> {
    const row = await (
      await this.#db()
    )
      .selectFrom(this.#twoFactor)
      .select('confirmed_at')
      .where('user_id', '=', userId)
      .where('confirmed_at', 'is not', null)
      .executeTakeFirst();

    return row?.confirmed_at == null ? undefined : new Date(row.confirmed_at);
  }

  /** @internal The account's authenticator row, confirmed or not; the service decrypts the secret. */
  async find(userId: AuthUserId): Promise<TotpRecord | undefined> {
    const row = await (
      await this.#db()
    )
      .selectFrom(this.#twoFactor)
      .select((eb) => [secret(eb, 'secret'), 'confirmed_at', 'last_used_step'])
      .where('user_id', '=', userId)
      .executeTakeFirst();

    if (row === undefined) return undefined;

    return {
      encryptedSecret: row.secret,
      confirmed: row.confirmed_at !== null,
      lastUsedStep: row.last_used_step === null ? null : Number(row.last_used_step),
    };
  }

  /** @internal Starts setting up an authenticator with this (encrypted) secret, replacing an unconfirmed attempt. Throws when one is already confirmed: disable it first. */
  async startSetup(userId: AuthUserId, encryptedSecret: string): Promise<void> {
    const now = this.#now();

    if (onMysql(this.#connections)) return this.#startSetupOnMysql(userId, encryptedSecret, now);
    // One statement decides, so parallel starts (a double click) never collide: the unique index on `user_id` turns the second into an
    // update of the unconfirmed row, and a confirmed row is never touched — then nothing changes and we refuse.
    const result = await (
      await this.#db()
    )
      .insertInto(this.#twoFactor)
      .values({
        user_id: userId,
        secret: encryptedSecret,
        confirmed_at: null,
        last_used_step: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict
          .column('user_id')
          .doUpdateSet({ secret: encryptedSecret, last_used_step: null, created_at: now, updated_at: now })
          .where(`${this.#twoFactor}.confirmed_at`, 'is', null),
      )
      .executeTakeFirst();

    if (result.numInsertedOrUpdatedRows === 0n)
      throw new Error('Two-factor authentication with an authenticator app is already on for this account: disable it first.');
  }

  /**
   * MySQL: the account's row is read with a lock, then inserted (none), updated (unconfirmed) or refused (confirmed), in one transaction. A start that
   * finds the unique index on `user_id` taken by a parallel one (the insert fails with a duplicate) reads again, at most three times in all: it then
   * finds the row and updates it. No `on duplicate key update`: its row count cannot tell a row it wrote from one it found, and it would act on
   * any other unique index of the table.
   */
  async #startSetupOnMysql(userId: AuthUserId, encryptedSecret: string, now: Date): Promise<void> {
    const db = await this.#db();

    for (let attempt = 1; ; attempt++) {
      try {
        const started = await mysqlTransaction(this.#connections, async () => {
          const row = await db
            .selectFrom(this.#twoFactor)
            .select(['id', 'confirmed_at'])
            .where('user_id', '=', userId)
            .forUpdate()
            .executeTakeFirst();

          if (row === undefined) {
            await db
              .insertInto(this.#twoFactor)
              .values({
                user_id: userId,
                secret: encryptedSecret,
                confirmed_at: null,
                last_used_step: null,
                created_at: now,
                updated_at: now,
              })
              .execute();

            return true;
          }

          if (row.confirmed_at !== null) return false;
          const updated = await db
            .updateTable(this.#twoFactor)
            .set({ secret: encryptedSecret, last_used_step: null, created_at: now, updated_at: now })
            .where('id', '=', row.id)
            .where('confirmed_at', 'is', null)
            .executeTakeFirst();

          return updated.numUpdatedRows > 0n;
        });

        if (!started)
          throw new Error(
            'Two-factor authentication with an authenticator app is already on for this account: disable it first.',
          );

        return;
      } catch (error) {
        if (!isUniqueViolation(error) || attempt >= 3) throw error;
      }
    }
  }

  /**
   * @internal
   * Confirms a started setup: the code's `step` counts as used, the secret is stored re-encrypted, and — when this is the
   * account's first factor — its recovery code hashes are stored, all in one transaction. `false` when there is nothing
   * to confirm (never started, or already confirmed); then nothing changed.
   *
   * The caller must afterwards end the user's other sign-ins (`auth.updateSessionKey()`) and take this device's remember-me token off its
   * own (`DROP_REMEMBER_TOKEN`): they were made without a second factor, and the remember-me sign-in treats every surviving token of such
   * an account as having proven one.
   */
  async confirm(
    userId: AuthUserId,
    step: number,
    reencryptedSecret: string,
    codeHashes: readonly string[] | null,
  ): Promise<boolean> {
    const db = await this.#db();

    return this.#transaction(async () => {
      const now = this.#now();
      const result = await db
        .updateTable(this.#twoFactor)
        .set({ confirmed_at: now, last_used_step: step, secret: reencryptedSecret, updated_at: now })
        .where('user_id', '=', userId)
        .where('confirmed_at', 'is', null)
        .executeTakeFirst();

      if (result.numUpdatedRows === 0n) return false;
      if (codeHashes !== null) await this.#replaceCodes(db, userId, codeHashes);

      return true;
    });
  }

  /**
   * @internal
   * Accepts a TOTP `step` — and stores the secret re-encrypted with the current key — only when it is newer than every step
   * used before. One conditional `UPDATE` decides: a code works once, even for parallel requests, and no older code works after a newer one.
   */
  async useStep(userId: AuthUserId, step: number, reencryptedSecret: string): Promise<boolean> {
    const result = await (
      await this.#db()
    )
      .updateTable(this.#twoFactor)
      .set({ last_used_step: step, secret: reencryptedSecret, updated_at: this.#now() })
      .where('user_id', '=', userId)
      .where('confirmed_at', 'is not', null)
      .where((eb) => eb.or([eb('last_used_step', 'is', null), eb('last_used_step', '<', step)]))
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /**
   * @internal Spends a recovery code by its hash: how many are left, or `undefined` when it is unknown or already spent. One conditional
   * `UPDATE`: a code works once, even in parallel.
   *
   * Outside a transaction of the app, spend and count share one transaction on every driver, and a count that fails leaves the code unspent;
   * on Postgres that transaction takes the lock of `#replaceCodes()` first. Inside a transaction of the app, the caller's rollback decides.
   *
   * MySQL: the account's codes are locked first, in the order of `deleteRecoveryCodes()`, so every wait for a code's row comes before the spend, and a spend and
   * a delete of the account's codes queue instead of deadlocking. The codes left are then read by id, because a locking count by `user_id` can
   * scan the table and lock other accounts' codes. A wrong code locks the account's codes too. Outside a transaction of the app, a deadlock
   * runs the spend again (three attempts in all), and a lock wait timeout leaves the code unspent.
   */
  async consumeRecoveryCode(userId: AuthUserId, codeHash: string): Promise<number | undefined> {
    const db = await this.#db();

    if (!onMysql(this.#connections)) {
      const spendAndCount = async () =>
        (await this.#spend(db, userId, codeHash)) ? this.remainingRecoveryCodes(userId) : undefined;

      // No lock in a transaction of the app, which may hold a code's row already.
      if (this.#connections.inTransaction()) return spendAndCount();

      // Explicit: the database's default level may be stricter, and a parallel spend would then fail instead of being refused.
      return this.#connections.transaction(
        async () => {
          // Before the spend: the count then sees a parallel spend, and no row is held while waiting.
          await this.#lockCodes(db, userId);

          return spendAndCount();
        },
        { isolationLevel: 'read committed' },
      );
    }

    const spendAndCount = async () => {
      // `id` only: with `used_at` the read is no longer covered by the index, and the server can scan the table.
      const codes = await db
        .selectFrom(this.#recoveryCodes)
        .select('id')
        .where('user_id', '=', userId)
        .orderBy('code_hash', 'asc')
        .forUpdate()
        .execute();

      if (!(await this.#spend(db, userId, codeHash))) return undefined;
      let left = 0;

      for (const { id } of codes) {
        // A locking read: it sees what is committed now, not the snapshot of a transaction of the app.
        const unspent = await db
          .selectFrom(this.#recoveryCodes)
          .select('id')
          .where('id', '=', id)
          .where('used_at', 'is', null)
          .forShare()
          .executeTakeFirst();

        if (unspent !== undefined) left++;
      }

      return left;
    };

    // No savepoint inside a transaction of the app: calls beside each other in it keep working, and a lock wait timeout or a deadlock ends it anyway.
    return this.#connections.inTransaction() ? spendAndCount() : mysqlTransaction(this.#connections, spendAndCount);
  }

  /** Marks the unspent code of this hash as used; `false` when the account has none. */
  async #spend(db: Connection<Tables>, userId: AuthUserId, codeHash: string): Promise<boolean> {
    const now = this.#now();
    const result = await db
      .updateTable(this.#recoveryCodes)
      .set({ used_at: now, updated_at: now })
      .where('user_id', '=', userId)
      .where(sql<boolean>`${sql.ref('code_hash')} = ${codeHash}`)
      .where('used_at', 'is', null)
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /** @internal Replaces every recovery code of the account (spent or not) with these hashes, in one transaction. */
  async replaceRecoveryCodes(userId: AuthUserId, codeHashes: readonly string[]): Promise<void> {
    const db = await this.#db();

    await this.#transaction(async () => {
      // `confirm()` locks the authenticator's row before it replaces codes: the same order here. Accounts without one have no row to lock.
      await db.selectFrom(this.#twoFactor).select('id').where('user_id', '=', userId).forUpdate().execute();
      await this.#replaceCodes(db, userId, codeHashes);
    });
  }

  /**
   * @internal Takes out exactly the codes of these hashes, and no other of the account: the undo of a call that stored them and then found its
   * session ended. Codes another request made since are not touched.
   */
  async removeRecoveryCodes(userId: AuthUserId, codeHashes: readonly string[]): Promise<void> {
    if (codeHashes.length === 0) return;
    const db = this.#withoutCheck();

    await this.#transaction(async () => {
      // Locked in hash order and deleted by id, as `deleteRecoveryCodes()` does.
      const ids = (
        await db
          .selectFrom(this.#recoveryCodes)
          .select('id')
          .where('user_id', '=', userId)
          .where((eb) => eb.or(codeHashes.map((hash) => secretEquals(eb, 'code_hash', hash))))
          .orderBy('code_hash', 'asc')
          .forUpdate()
          .execute()
      ).map((row) => row.id);

      for (const id of ids) await db.deleteFrom(this.#recoveryCodes).where('id', '=', id).where('user_id', '=', userId).execute();
    });
  }

  /**
   * @internal Takes out the unconfirmed setup that holds exactly this encrypted secret, and nothing else: the undo of a `startSetup()` whose
   * session ended. An authenticator another request confirmed since stays.
   */
  async removeSetup(userId: AuthUserId, encryptedSecret: string): Promise<void> {
    const db = this.#withoutCheck();

    await this.#transaction(async () => {
      await db
        .deleteFrom(this.#twoFactor)
        .where('user_id', '=', userId)
        .where('confirmed_at', 'is', null)
        .where((eb) => secretEquals(eb, 'secret', encryptedSecret))
        .execute();
    });
  }

  /** @internal How many recovery codes of the account are unspent; `TwoFactor.status()` reports it. */
  async remainingRecoveryCodes(userId: AuthUserId): Promise<number> {
    const { remaining } = await (
      await this.#db()
    )
      .selectFrom(this.#recoveryCodes)
      .select((eb) => eb.fn.countAll<number | string>().as('remaining'))
      .where('user_id', '=', userId)
      .where('used_at', 'is', null)
      .executeTakeFirstOrThrow();

    return Number(remaining);
  }

  /** @internal Removes the authenticator; with `lastFactor` the recovery codes go in the same transaction (they belong to the account's factors, not to this one). */
  async removeTotp(userId: AuthUserId, { lastFactor }: { lastFactor: boolean }): Promise<void> {
    const db = this.#withoutCheck();

    await this.#transaction(async () => {
      await db.deleteFrom(this.#twoFactor).where('user_id', '=', userId).execute();
      if (lastFactor) await deleteRecoveryCodes(this.#connections, this.#recoveryCodes, userId, 'The two-factor store');
    });
  }

  /** Removes the authenticator and every recovery code (the operator's reset). */
  async removeAll(userId: AuthUserId): Promise<void> {
    await this.removeTotp(userId, { lastFactor: true });
  }

  /**
   * `db` is the checked connection of the caller, which has the check behind it before its transaction opens.
   *
   * Two calls for one account leave the codes of one, also when nothing else keeps them apart. On Postgres this needs READ COMMITTED,
   * which `claimTransaction()` sets: at a stricter level the snapshot is older than the lock's wait, and codes another call inserted for an
   * account that had none are not seen.
   */
  async #replaceCodes(db: Connection<Tables>, userId: AuthUserId, codeHashes: readonly string[]): Promise<void> {
    // Before the delete, so that its snapshot is taken after the wait.
    await this.#lockCodes(db, userId);
    await deleteRecoveryCodes(this.#connections, this.#recoveryCodes, userId, 'The two-factor store');
    if (codeHashes.length === 0) return;
    const now = this.#now();

    await db
      .insertInto(this.#recoveryCodes)
      .values(codeHashes.map((hash) => ({ user_id: userId, code_hash: hash, used_at: null, created_at: now, updated_at: now })))
      .execute();
    // MySQL: this locking read waits for another call's uncommitted codes. Each call has inserted before it reads, so at least one of two sees
    // the other's codes and deletes them. When both do, one is the deadlock victim; a transaction of the store's own runs again. A lock before
    // the insert would not do: an account without codes has no row to wait on.
    if (onMysql(this.#connections))
      await deleteRecoveryCodes(this.#connections, this.#recoveryCodes, userId, 'The two-factor store', codeHashes);
  }

  /** Postgres: holds the account's recovery codes against other holders until the transaction ends. Accounts whose hashes collide only wait for each other. */
  async #lockCodes(db: Connection<Tables>, userId: AuthUserId): Promise<void> {
    if (this.#connections.options().driver !== 'pgsql') return;

    await sql`select pg_catalog.pg_advisory_xact_lock(${REPLACE_LOCK_CLASS}, pg_catalog.hashtext(${this.#recoveryCodes} || pg_catalog.chr(1) || ${String(userId)}))`.execute(
      db,
    );
  }

  /** A transaction; on MySQL a store's own at read committed, which locks no gaps (the recovery codes are deleted by id after a locking read by `user_id`, and inserted) and runs again after a deadlock. */
  #transaction<R>(work: () => Promise<R>): Promise<R> {
    return onMysql(this.#connections) ? mysqlTransaction(this.#connections, work) : this.#connections.transaction(work);
  }

  #now(): Date {
    return new Date(this.#clock.now());
  }

  /** The connection of a call that only removes what is stored (the authenticator and the recovery codes), which the table check does not gate. The framework's reset, disable and password-reset flows read the factors first, through the gated `factors()`, and stop with D6 on a refused table. */
  #withoutCheck() {
    return storeDatabase<Tables>(this.#connections, 'The two-factor store');
  }

  async #db() {
    const db = this.#withoutCheck();

    await this.#tables.pass();

    return db;
  }
}
