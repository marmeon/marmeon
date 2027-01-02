import { createHash, randomBytes } from 'node:crypto';
import { Clock, err, ok, type Result } from '@marmeon/core';
import { Connections, Repository, type Generated, type RowOf } from '@marmeon/database';
import { tableHasColumn } from '@marmeon/database/internal';
import { mysqlTransaction, onMysql, textKey } from '../mysql.ts';
import { CUSTOM_TABLE_MIGRATION, KIT_MIGRATION, StoreTableCheck, storeDatabase } from '../store-drivers.ts';
import { TwoFactorState, type SecondFactor } from '../two-factor/state.ts';
import { deleteRecoveryCodes, RECOVERY_CODES_TABLE, TWO_FACTOR_TABLE } from '../two-factor/store.ts';
import { assertTableName } from '../table-names.ts';
import type { AuthUserId } from '../user.ts';

/** The table the app's migration creates — see {@link PasskeyTable}. */
export const PASSKEYS_TABLE = 'passkeys';

/**
 * The columns {@link PasskeyStore} needs on `passkeys`. The public key is public: stored as it is, not `.secret()`.
 * `user_handle` is the account's random handle, the same in every row of the account.
 *
 * A table with the column `credential_id_hash` is written and found by the hash; one without it by `credential_id`: docs/passkeys.md#the-credential-id-hash.
 */
export interface PasskeyTable {
  id: Generated<number>;
  user_id: number | string;
  user_handle: string;
  credential_id: string;
  public_key: string;
  algorithm: number;
  sign_count: number | string;
  transports: unknown;
  aaguid: string;
  backup_eligible: boolean | number;
  backed_up: boolean | number;
  name: string;
  last_used_at: string | Date | null;
  /** Set when a sign count went backwards: the passkey no longer signs in until its owner releases it with the password. */
  suspended_at: string | Date | null;
  created_at: Generated<string | Date>;
  updated_at: Generated<string | Date>;
}

/** The columns readiness waits for on `passkeys`. */
export const PASSKEY_COLUMNS = [
  'id',
  'user_id',
  'user_handle',
  'credential_id',
  'public_key',
  'algorithm',
  'sign_count',
  'transports',
  'aaguid',
  'backup_eligible',
  'backed_up',
  'name',
  'last_used_at',
  'suspended_at',
  'created_at',
  'updated_at',
] as const satisfies readonly (keyof PasskeyTable)[];

type Tables = {
  [PASSKEYS_TABLE]: PasskeyTable;
  [TWO_FACTOR_TABLE]: { id: number; user_id: number | string; confirmed_at: string | Date | null };
};

/** The column of the hash shape: not in {@link PasskeyTable}, so an app without it is never asked for it. */
const HASH_COLUMN = 'credential_id_hash';

/** The row of a table in the hash shape. */
type HashedPasskeyTable = PasskeyTable & { credential_id_hash: string };
type HashedTables = Omit<Tables, typeof PASSKEYS_TABLE> & { [PASSKEYS_TABLE]: HashedPasskeyTable };

const credentialHash = (id: string) => createHash('sha256').update(id, 'utf8').digest('hex');

/** A stored passkey. */
export interface PasskeyRecord {
  readonly id: number;
  readonly userId: AuthUserId;
  /** The account's user handle, base64url. */
  readonly userHandle: string;
  readonly credentialId: string;
  readonly publicKey: string;
  readonly algorithm: number;
  readonly signCount: number;
  readonly transports: readonly string[];
  readonly aaguid: string;
  readonly backupEligible: boolean;
  readonly backedUp: boolean;
  readonly name: string;
  readonly lastUsedAt: Date | null;
  /** Since when the passkey is suspended (a possible clone), or `null`. */
  readonly suspendedAt: Date | null;
  readonly createdAt: Date;
}

/** What {@link PasskeyStore.create} takes: a verified registration plus the account and a name. */
export interface NewPasskey {
  readonly userId: AuthUserId;
  readonly userHandle: string;
  readonly credentialId: string;
  readonly publicKey: string;
  readonly algorithm: number;
  readonly signCount: number;
  readonly transports: readonly string[];
  readonly aaguid: string;
  readonly backupEligible: boolean;
  readonly backedUp: boolean;
  readonly name: string;
}

abstract class PasskeyRows extends Repository<typeof PASSKEYS_TABLE, Tables> {}

/** The repository of the passkey rows in `table`; a repository takes its table from a static, so each store makes a class of its own. */
function rowsIn(table: typeof PASSKEYS_TABLE) {
  return class extends PasskeyRows {
    static readonly table = table;
  };
}

abstract class HashedPasskeyRows extends Repository<typeof PASSKEYS_TABLE, HashedTables> {}

function hashedRowsIn(table: typeof PASSKEYS_TABLE) {
  return class extends HashedPasskeyRows {
    static readonly table = table;
  };
}

const flag = (value: unknown) => value === true || value === 1 || value === '1' || value === 't';

function recordOf(row: RowOf<PasskeyTable>): PasskeyRecord {
  const transports = typeof row.transports === 'string' ? (JSON.parse(row.transports) as unknown) : row.transports;

  return {
    id: Number(row.id),
    userId: row.user_id as AuthUserId,
    userHandle: row.user_handle,
    credentialId: row.credential_id,
    publicKey: row.public_key,
    algorithm: Number(row.algorithm),
    signCount: Number(row.sign_count),
    transports: Array.isArray(transports) ? transports.filter((item): item is string => typeof item === 'string') : [],
    aaguid: row.aaguid,
    backupEligible: flag(row.backup_eligible),
    backedUp: flag(row.backed_up),
    name: row.name,
    lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at),
    suspendedAt: row.suspended_at === null ? null : new Date(row.suspended_at),
    createdAt: new Date(row.created_at),
  };
}

/**
 * The passkeys of the accounts, on the app's `passkeys` table. Binding it (next to the TOTP store, through `combineFactors`)
 * as the {@link TwoFactorState} makes a registered passkey a second factor of its account.
 *
 * The sign count is written by a single conditional `UPDATE`: of parallel sign-ins with one counter exactly one wins.
 */
export class PasskeyStore extends TwoFactorState {
  readonly #connections: Connections;
  readonly #clock: Clock;
  readonly #passkeys: typeof PASSKEYS_TABLE;
  readonly #twoFactor: typeof TWO_FACTOR_TABLE;
  readonly #recoveryCodes: typeof RECOVERY_CODES_TABLE;
  readonly #rows: ReturnType<typeof rowsIn>;
  readonly #hashedRows: ReturnType<typeof hashedRowsIn>;
  readonly #tables: StoreTableCheck;
  #hashShape: boolean | undefined;

  /**
   * @internal Built by the container. `tables`: the tables of the passkeys and, for the removal of the last factor, of the TOTP factor and
   * the recovery codes (default `passkeys`, `two_factor_authentications` and `two_factor_recovery_codes`, plain lower-case names).
   */
  constructor(
    connections: Connections,
    clock: Clock,
    options: {
      readonly tables?: { readonly passkeys?: string; readonly twoFactor?: string; readonly recoveryCodes?: string };
    } = {},
  ) {
    super();
    this.#connections = connections;
    this.#clock = clock;
    // The statements are typed on the default names; the names given here are checked and reach them as identifiers only.
    this.#passkeys = assertTableName('PasskeyStore', options.tables?.passkeys ?? PASSKEYS_TABLE) as typeof PASSKEYS_TABLE;
    this.#twoFactor = assertTableName('PasskeyStore', options.tables?.twoFactor ?? TWO_FACTOR_TABLE) as typeof TWO_FACTOR_TABLE;
    this.#recoveryCodes = assertTableName(
      'PasskeyStore',
      options.tables?.recoveryCodes ?? RECOVERY_CODES_TABLE,
    ) as typeof RECOVERY_CODES_TABLE;
    this.#rows = rowsIn(this.#passkeys);
    this.#hashedRows = hashedRowsIn(this.#passkeys);
    this.#tables = new StoreTableCheck(connections, 'the passkey store', async () => {
      // The key the store relies on is the one of the shape the table has; an answer that may not be remembered (the schema is changing) is asked again at the next call.
      const { found, keep } = await this.#hashLookup();
      const twoFactorMigration = (table: string, standard: string) =>
        table === standard ? KIT_MIGRATION : CUSTOM_TABLE_MIGRATION;

      return {
        keep,
        tables: [
          {
            table: this.#passkeys,
            migration: this.#passkeys === PASSKEYS_TABLE ? KIT_MIGRATION : CUSTOM_TABLE_MIGRATION,
            unique: [
              { columns: ['id'], why: 'a passkey is updated and removed by its id, which must name one row' },
              found
                ? { columns: [HASH_COLUMN], why: 'a credential is found by its hash, and belongs to one account' }
                : {
                    columns: ['credential_id'],
                    why: 'a credential is found by its id, and belongs to one account (the statement below works while credential_id is at most 768 characters on the default row format; a longer one needs the column credential_id_hash instead, see docs/passkeys.md#the-credential-id-hash)',
                  },
            ],
          },
          // Only `remove()` reads and deletes them: a table that is not there stops that call, not the registration of a passkey.
          {
            table: this.#twoFactor,
            migration: twoFactorMigration(this.#twoFactor, TWO_FACTOR_TABLE),
            unique: [],
            optional: true,
          },
          {
            table: this.#recoveryCodes,
            migration: twoFactorMigration(this.#recoveryCodes, RECOVERY_CODES_TABLE),
            unique: [{ columns: ['id'], why: 'a recovery code is deleted by its id, which must name one row' }],
            optional: true,
          },
        ],
      };
    });
  }

  /** `['passkey']` when the account has at least one passkey, a suspended one included: a suspension must not take the second factor away. */
  async factors(userId: AuthUserId): Promise<readonly SecondFactor[]> {
    const row = await (await this.#db()).selectFrom(this.#passkeys).select('id').where('user_id', '=', userId).executeTakeFirst();

    return row === undefined ? [] : ['passkey'];
  }

  /** The registration of the account's oldest passkey. */
  async enabledSince(userId: AuthUserId): Promise<Date | undefined> {
    const row = await (
      await this.#db()
    )
      .selectFrom(this.#passkeys)
      .select('created_at')
      .where('user_id', '=', userId)
      .orderBy('created_at', 'asc')
      .executeTakeFirst();

    return row === undefined ? undefined : new Date(row.created_at);
  }

  /**
   * @internal
   * The account's user handle, base64url: the one its passkeys already carry, else a fresh one of 32 random bytes (never the id or
   * the address). The caller puts the handle into the registration options and keeps it with the open challenge, then hands that
   * same value to {@link create} — it never asks again: the authenticator holds the handle from the options, and a passkey stored
   * with another one could not sign in. An account may therefore end up with two handles after a race; that is harmless.
   */
  async userHandle(userId: AuthUserId): Promise<string> {
    const row = await (
      await this.#db()
    )
      .selectFrom(this.#passkeys)
      .select('user_handle')
      .where('user_id', '=', userId)
      .executeTakeFirst();

    return row?.user_handle ?? randomBytes(32).toString('base64url');
  }

  /** @internal Stores a passkey; `duplicate` when the credential id is already registered (to any account). */
  async create(passkey: NewPasskey): Promise<Result<PasskeyRecord, { kind: 'duplicate' }>> {
    // The driver first: a driver the stores have no SQL for is refused before the repository takes a connection. The
    // repository keeps `Connections` (no `using(db)`), so its transaction goes through `Connections.transaction()` and its lock.
    await this.#db();
    const now = this.#now();
    const values = {
      user_id: passkey.userId,
      user_handle: passkey.userHandle, // stored exactly as given: it is the handle the authenticator got in the options (see `userHandle()`)
      credential_id: passkey.credentialId,
      public_key: passkey.publicKey,
      algorithm: passkey.algorithm,
      sign_count: passkey.signCount,
      transports: JSON.stringify(passkey.transports),
      aaguid: passkey.aaguid,
      backup_eligible: passkey.backupEligible,
      backed_up: passkey.backedUp,
      name: passkey.name,
      last_used_at: null,
      suspended_at: null,
      created_at: now,
      updated_at: now,
    };

    if (await this.#hashed()) {
      const hashed = await new this.#hashedRows(this.#connections).tryInsert({
        ...values,
        [HASH_COLUMN]: credentialHash(passkey.credentialId),
      });

      if (hashed.ok) return ok(recordOf(hashed.value));

      // The unique index is on the hash; the caller knows the credential id.
      return err(
        hashed.error.columns.length === 1 && hashed.error.columns[0] === HASH_COLUMN
          ? { ...hashed.error, columns: ['credential_id'] }
          : hashed.error,
      );
    }

    const result = await new this.#rows(this.#connections).tryInsert(values);

    return result.ok ? ok(recordOf(result.value)) : result;
  }

  /** @internal The usable (not suspended) passkey with this credential id, of any account — the caller checks that it belongs to the one expected. */
  async findByCredentialId(credentialId: string): Promise<PasskeyRecord | undefined> {
    textKey(this.#connections, credentialId, 'The credential id of a passkey');
    const db = await this.#db();

    // A suspended passkey is not found: it signs nobody in until it is released.
    if (await this.#hashed()) {
      // The hash finds the row, the id decides.
      const found = await this.#hashedDb()
        .selectFrom(this.#passkeys)
        .selectAll()
        .where(HASH_COLUMN, '=', credentialHash(credentialId))
        .where('suspended_at', 'is', null)
        .executeTakeFirst();

      return found !== undefined && found.credential_id === credentialId ? recordOf(found) : undefined;
    }

    const row = await db
      .selectFrom(this.#passkeys)
      .selectAll()
      .where('credential_id', '=', credentialId)
      .where('suspended_at', 'is', null)
      .executeTakeFirst();

    return row === undefined ? undefined : recordOf(row);
  }

  /** The account's passkeys, oldest first. */
  async forUser(userId: AuthUserId): Promise<readonly PasskeyRecord[]> {
    const rows = await (
      await this.#db()
    )
      .selectFrom(this.#passkeys)
      .selectAll()
      .where('user_id', '=', userId)
      .orderBy('id', 'asc')
      .execute();

    return rows.map(recordOf);
  }

  /**
   * @internal
   * Moves the sign count of passkey `id` from `previous` to `next` and notes the use — only when the stored count is still
   * `previous`. `false` when it is not: another sign-in got there first, and this one must be refused.
   */
  async updateCounter(id: number, previous: number, next: number, backedUp: boolean): Promise<boolean> {
    const now = this.#now();
    const result = await (
      await this.#db()
    )
      .updateTable(this.#passkeys)
      .set({ sign_count: next, backed_up: backedUp, last_used_at: now, updated_at: now })
      .where('id', '=', id)
      .where('sign_count', '=', previous)
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /** @internal Suspends a passkey (a possible clone); `false` if it was already suspended or is gone. */
  async suspend(id: number): Promise<boolean> {
    const now = this.#now();
    const result = await (
      await this.#db()
    )
      .updateTable(this.#passkeys)
      .set({ suspended_at: now, updated_at: now })
      .where('id', '=', id)
      .where('suspended_at', 'is', null)
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /** @internal Lets the account's suspended passkey sign in again; `false` when it has none that is suspended. The caller has checked the password. */
  async release(userId: AuthUserId, id: number): Promise<boolean> {
    const result = await (
      await this.#db()
    )
      .updateTable(this.#passkeys)
      .set({ suspended_at: null, updated_at: this.#now() })
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .where('suspended_at', 'is not', null)
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /** @internal Renames the account's passkey; `false` when it has none with this id. */
  async rename(userId: AuthUserId, id: number, name: string): Promise<boolean> {
    const result = await (
      await this.#db()
    )
      .updateTable(this.#passkeys)
      .set({ name, updated_at: this.#now() })
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    return result.numUpdatedRows > 0n;
  }

  /**
   * @internal
   * Removes the account's passkey, or refuses: `not-found` when it has none with this id, `last-factor` when it is the account's last
   * factor — no other passkey, no confirmed authenticator — and `lastFactorAllowed` is false (the caller has not seen a fresh password).
   * The decision is made here, inside the transaction, after the account's passkey rows are locked: two removals at once
   * cannot both see another factor still there. The recovery codes go with the last factor in the same transaction (they belong to
   * the account's factors, not to this one); a refusal changes nothing.
   */
  async remove(
    userId: AuthUserId,
    id: number,
    { lastFactorAllowed }: { lastFactorAllowed: boolean },
  ): Promise<Result<{ lastFactor: boolean }, { kind: 'not-found' } | { kind: 'last-factor' }>> {
    const db = await this.#db();
    const mysql = onMysql(this.#connections);
    const work = async () => {
      // The account's rows are locked in id order on every driver. Postgres locks in the order its plan delivers rows, and after an update a sequential scan and an index scan
      // deliver them differently. On MySQL the `user_id` index already holds them in id order, so this covering read stays on it: a read of whole rows ordered by id can scan the primary key instead.
      await db.selectFrom(this.#passkeys).select('id').where('user_id', '=', userId).orderBy('id', 'asc').forUpdate().execute();
      const result = await db.deleteFrom(this.#passkeys).where('id', '=', id).where('user_id', '=', userId).executeTakeFirst();

      if (result.numDeletedRows === 0n) return err({ kind: 'not-found' as const });
      // MySQL: both reads that decide are locking reads. A plain read sees the snapshot of the transaction's first plain read, which in a transaction of the
      // app can predate the lock, and the factor that was added since would not be seen. The share lock on the confirmed authenticator keeps its removal back until the commit.
      const others = db.selectFrom(this.#passkeys).select('id').where('user_id', '=', userId);
      const otherPasskey = await (mysql ? others.forShare() : others).executeTakeFirst();
      const confirmed = db
        .selectFrom(this.#twoFactor)
        .select('id')
        .where('user_id', '=', userId)
        .where('confirmed_at', 'is not', null);
      const totp = await (mysql ? confirmed.forShare() : confirmed).executeTakeFirst();
      const lastFactor = otherPasskey === undefined && totp === undefined;

      if (lastFactor && !lastFactorAllowed) return err({ kind: 'last-factor' as const }); // an err rolls the delete back
      if (lastFactor) await deleteRecoveryCodes(this.#connections, this.#recoveryCodes, userId, 'The passkey store');

      return ok({ lastFactor });
    };

    return mysql ? mysqlTransaction(this.#connections, work) : this.#connections.transaction(work);
  }

  /** Removes every passkey of the account (the operator's reset); the recovery codes are the caller's. */
  async removeAll(userId: AuthUserId): Promise<void> {
    const db = this.#withoutCheck();
    const work = async () => {
      // Locked in id order, as `remove()` does, and deleted by id in that order: one statement by `user_id` deletes in the order of its plan, which can be the opposite one.
      const ids = (
        await db.selectFrom(this.#passkeys).select('id').where('user_id', '=', userId).orderBy('id', 'asc').forUpdate().execute()
      ).map((row) => row.id);

      for (const id of ids) await db.deleteFrom(this.#passkeys).where('id', '=', id).where('user_id', '=', userId).execute();
    };

    await (onMysql(this.#connections) ? mysqlTransaction(this.#connections, work) : this.#connections.transaction(work));
  }

  /** Whether the table has `credential_id_hash`: what the app's migrations say, remembered only while the schema metadata is settled. */
  async #hashed(): Promise<boolean> {
    return (await this.#hashLookup()).found;
  }

  /** {@link #hashed} and whether the answer is remembered (`keep`): the table check asks again at its next call when it is not. */
  async #hashLookup(): Promise<{ readonly found: boolean; readonly keep: boolean }> {
    if (this.#hashShape !== undefined) return { found: this.#hashShape, keep: true };
    const { found, keep } = await tableHasColumn(this.#connections, 'default', this.#passkeys, HASH_COLUMN);

    if (keep) this.#hashShape = found;

    return { found, keep };
  }

  #now(): Date {
    return new Date(this.#clock.now());
  }

  /** The same connection as {@link #db}, typed on the hash shape; the caller has been through `#db()`, which made the table check. */
  #hashedDb() {
    return storeDatabase<HashedTables>(this.#connections, 'The passkey store');
  }

  /** The connection of a call that only removes what is stored (the account's passkeys), which the table check does not gate. The framework's flows that end passkeys read the factors first, through the gated `factors()`, and stop with D6 on a refused table. */
  #withoutCheck() {
    return storeDatabase<Tables>(this.#connections, 'The passkey store');
  }

  async #db() {
    const db = this.#withoutCheck();

    await this.#tables.pass();

    return db;
  }
}
