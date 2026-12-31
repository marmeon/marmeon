import { createHash, randomInt } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { Clock, ContainerError, durationToSeconds, type Duration } from '@marmeon/core';
import { Connections, secretEquals, type Generated, type JsonColumn, type Secret } from '@marmeon/database';
import { mysqlTransaction, onMysql } from './mysql.ts';
import { CUSTOM_TABLE_MIGRATION, KIT_MIGRATION, StoreTableCheck, retryStatement, storeDatabase } from './store-drivers.ts';
import { AuthConfig } from './config.ts';
import type { AuthUserId, IdOf } from './user.ts';
import { assertTableName } from './table-names.ts';
import { guardNames } from './guard-names.ts';
import { withCode } from '@marmeon/core/internal';

/** The table the app's migration creates (`make:auth` writes it) — see {@link AccessTokenTable}. */
export const ACCESS_TOKEN_TABLE = 'personal_access_tokens';

/**
 * The columns {@link DatabaseAccessTokens} needs — the `personal_access_tokens` migration `make:auth` writes into
 * `modules/auth/migrations/` creates them (the token only as its hash, a unique `secret()` column).
 */
export interface AccessTokenTable {
  id: Generated<AccessTokenId>;
  user_id: number | string;
  name: string;
  token_hash: Secret<string>;
  abilities: JsonColumn;
  last_used_at: string | Date | null;
  expires_at: string | Date | null;
  created_at: Generated<string | Date>;
  updated_at: Generated<string | Date>;
}

/** The columns readiness waits for on `personal_access_tokens`. */
export const ACCESS_TOKEN_COLUMNS = [
  'id',
  'user_id',
  'name',
  'token_hash',
  'abilities',
  'last_used_at',
  'expires_at',
  'created_at',
  'updated_at',
] as const satisfies readonly (keyof AccessTokenTable)[];

/** The primary key of a token row: a number in the starter kit's table, a string in one with UUID keys. */
export type AccessTokenId = number | string;

/** What a new token may do and for how long: both are named, so a token never gets everything and forever by accident. */
export interface AccessTokenOptions {
  /** The abilities the token grants (`tokenCan()`, `abilities()`); `['*']` grants everything. */
  readonly abilities: readonly string[];
  /** How long the token works (a {@link Duration}), or `null` for a token that never expires. */
  readonly expiresIn: Duration | null;
}

/** A token as the app sees it — never with its secret. */
export interface AccessToken {
  readonly id: AccessTokenId;
  readonly userId: AuthUserId;
  readonly name: string;
  readonly abilities: readonly string[];
  readonly lastUsedAt: string | null;
  readonly expiresAt: string | null;
  readonly createdAt: string;
}

/** What `authenticate('api')` adds next to the user: the token the request came with. */
export interface WithToken {
  readonly token: AccessToken;
}

/**
 * Personal access tokens: opaque, `marmeon_<40 characters><crc32>`. The prefix and the checksum let secret scanners find leaked
 * tokens; only a SHA-256 of the secret, under a prefix of its own, is stored and looked up — 62⁴⁰ ≈ 2²³⁸ possibilities need no
 * slow hash, and a slow hash per API request would be a lever for anyone sending invalid tokens. See `docs/api-tokens.md#the-token-format`.
 *
 * Your own store extends this class and implements every method; none has a default, and a member added later has one only if it is
 * not security-relevant. See `docs/authentication.md#your-own-stores`.
 */
export abstract class AccessTokenStore {
  /** A mark without meaning: only a subclass fits the type, so a store that merely `implements` this contract does not compile. */
  readonly #contract = true;

  /** Refuses to be built itself: the container builds an unbound abstract key as an empty object, which would fail much later. */
  constructor() {
    if (new.target === AccessTokenStore)
      throw new ContainerError(
        withCode('K1', `AccessTokenStore is abstract: bind a store with container.singleton(AccessTokenStore, YourStore).`),
        { reason: 'unbound', key: 'AccessTokenStore', path: [] },
      );
  }

  /**
   * A new token — the plain text is returned once and never stored. `abilities` and `expiresIn` are required: `['*']` grants everything,
   * `expiresIn: null` never expires. `DatabaseAccessTokens` throws a `TypeError` for options that lack either (untyped callers), before it writes anything.
   * See `docs/api-tokens.md#creating-tokens`.
   */
  abstract create(
    userId: AuthUserId,
    name: string,
    options: AccessTokenOptions,
  ): Promise<{ plainText: string; token: AccessToken }>;
  /** The token for a presented plain text — `undefined` for malformed, unknown, wrong, revoked or expired ones, all alike. */
  abstract find(plainText: string): Promise<AccessToken | undefined>;
  /** Notes the use (at most once a minute, not a write per request). */
  abstract touch(token: AccessToken): Promise<void>;
  abstract list(userId: AuthUserId): Promise<AccessToken[]>;
  /** Revokes one token of the user — `false` if the user has no such token. */
  abstract revoke(userId: AuthUserId, id: AccessTokenId): Promise<boolean>;
  /** Revokes every token of the user (a new password with `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true`) — how many. */
  abstract revokeAll(userId: AuthUserId): Promise<number>;
  /**
   * Deletes the tokens that expired more than `graceSeconds` ago (`marmeon auth:prune-tokens`) — they stop working when
   * they expire, but stay listed until pruned. How many. Tokens without an expiry stay until revoked.
   */
  abstract prune(graceSeconds?: number): Promise<number>;
  /** Revokes the tokens of every user (`AccountSessions.endEveryone()`, unless `accessTokens: false`) — how many. */
  abstract revokeEveryone(): Promise<number>;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const checksum = (value: string) => crc32(value).toString(16).padStart(8, '0');

/** The domain the hash of a token's secret is taken in: a secret hashed any other way (the plain SHA-256 of tokens with a `|`, the form issued before) finds no row. */
const HASH_DOMAIN = 'marmeon-access-token:v2:';
/** The domain of a presented string that is no token: it costs the same lookup and can match no stored hash. */
const MALFORMED_DOMAIN = 'marmeon-access-token:malformed:';

/** The start of the domain of a package guard's tokens; the guard's name and a `:` follow. Guard names and token secrets contain no `:`, so one domain's input is never another's. */
const GUARD_HASH_DOMAIN = 'marmeon-access-token:v2:guard:';

/** What is stored for a token — and what is looked up for the one presented. */
export function hashToken(value: string): string {
  return hashTokenIn(HASH_DOMAIN, value);
}

/** @internal The hash of a secret in the domain of a store (the app's, or a package guard's). */
export function hashTokenIn(domain: string, value: string): string {
  return sha256(`${domain}${value}`);
}

/** Checks the shape and the checksum of a presented token — without the database. */
export function parseAccessToken(plainText: string, prefix: string): { secret: string } | undefined {
  if (typeof plainText !== 'string' || !plainText.startsWith(prefix)) return undefined;
  const match = /^([A-Za-z0-9]{40})([0-9a-f]{8})$/.exec(plainText.slice(prefix.length));

  if (!match) return undefined;
  const [, secret, sum] = match as unknown as [string, string, string];

  // The checksum covers prefix and secret: a typo anywhere fails here.
  if (checksum(`${prefix}${secret}`) !== sum) return undefined;

  return { secret };
}

/** A token of a package guard: `userId` is the guard's user id, `guard` the guard's name. See `docs/authentication.md#api-tokens-of-a-guard`. */
export interface GuardAccessToken<U extends { readonly id: string | number }> extends Omit<AccessToken, 'userId'> {
  readonly userId: IdOf<U>;
  readonly guard: string;
}

/**
 * The token store of a package guard, typed by the guard's user. `touch` is left out on purpose: the guard's `authenticateToken()` notes a use
 * when it authenticates a request with the token. So is `prune`: `auth:prune-tokens` prunes the guard's store. See `docs/authentication.md#api-tokens-of-a-guard`.
 */
export type GuardAccessTokens<U extends { readonly id: string | number }> = Omit<
  AccessTokenStore,
  'create' | 'find' | 'list' | 'revoke' | 'revokeAll' | 'touch' | 'prune'
> & {
  create(userId: IdOf<U>, name: string, options: AccessTokenOptions): Promise<{ plainText: string; token: GuardAccessToken<U> }>;
  find(plainText: string): Promise<GuardAccessToken<U> | undefined>;
  list(userId: IdOf<U>): Promise<GuardAccessToken<U>[]>;
  revoke(userId: IdOf<U>, id: AccessTokenId): Promise<boolean>;
  revokeAll(userId: IdOf<U>): Promise<number>;
};

/**
 * The default {@link AccessTokenStore}, on the app's `personal_access_tokens` table. `table` names another table; a package guard's store
 * also gets its `guard`, hashes under a domain of that guard, and its tokens carry a `guard` key.
 */
export class DatabaseAccessTokens extends AccessTokenStore {
  readonly #connections: Connections;
  readonly #prefix: string;
  readonly #clock: Clock;
  readonly #table: typeof ACCESS_TOKEN_TABLE;
  readonly #tables: StoreTableCheck;
  readonly #guard: string | undefined;
  readonly #domain: string;

  /**
   * @internal Built by the container. `table`: the table of the tokens (default `personal_access_tokens`, a plain lower-case name);
   * `guard`: the name of the package guard whose tokens these are — they are hashed under a domain of that guard.
   */
  constructor(
    connections: Connections,
    config: AuthConfig,
    clock: Clock,
    options: { readonly table?: string; readonly guard?: string } = {},
  ) {
    super();
    this.#connections = connections;
    this.#prefix = config.tokenPrefix;
    this.#clock = clock;
    // The statements are typed on the default name; the name given here is checked and reaches them as an identifier only.
    this.#table = assertTableName('DatabaseAccessTokens', options.table ?? ACCESS_TOKEN_TABLE) as typeof ACCESS_TOKEN_TABLE;
    this.#tables = new StoreTableCheck(connections, 'the access-token store', [
      {
        table: this.#table,
        migration: this.#table === ACCESS_TOKEN_TABLE ? KIT_MIGRATION : CUSTOM_TABLE_MIGRATION,
        unique: [
          { columns: ['id'], why: 'a token is touched and revoked by its id, which must name one row' },
          { columns: ['token_hash'], why: 'a token is found by its hash, so two rows with one hash would make one token two' },
        ],
      },
    ]);

    if (options.guard !== undefined) {
      guardNames(options.guard); // throws the TypeError for a name that is none
      // A guard's rows stay apart by the table alone for list, revoke, revokeAll, prune and touch: they filter by user or id only.
      if (this.#table === ACCESS_TOKEN_TABLE)
        throw new TypeError(
          `DatabaseAccessTokens: the store of guard "${options.guard}" needs a table of its own, not ${ACCESS_TOKEN_TABLE}.`,
        );
    }

    this.#guard = options.guard;
    this.#domain = options.guard === undefined ? HASH_DOMAIN : `${GUARD_HASH_DOMAIN}${options.guard}:`;
  }

  /** @internal The table the tokens are in; the readiness check waits for it. */
  get table(): string {
    return this.#table;
  }

  async create(userId: AuthUserId, name: string, options: AccessTokenOptions) {
    const { abilities, expiresIn } = checkOptions(options);
    const db = await this.#db(); // the driver first: one the stores have no SQL for is refused before anything is generated
    const secret = Array.from({ length: 40 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const now = new Date(this.#clock.now());
    const values = {
      user_id: userId,
      name,
      token_hash: hashTokenIn(this.#domain, secret),
      abilities: JSON.stringify(abilities),
      last_used_at: null,
      expires_at: expiresIn === null ? null : new Date(now.getTime() + Math.floor(durationToSeconds(expiresIn)) * 1000),
      created_at: now,
      updated_at: now,
    };
    // MySQL has no `returning`: the row is read back in the same transaction by the hash of the token, which is unique and which this call knows, never by a generated id
    // (that would depend on the migration metadata of the connection and on how the key is generated).
    const row = onMysql(this.#connections)
      ? await mysqlTransaction(this.#connections, async () => {
          await db.insertInto(this.#table).values(values).execute();
          const found = await db
            .selectFrom(this.#table)
            .select(['id', 'user_id', 'name', 'abilities', 'last_used_at', 'expires_at', 'created_at'])
            .where((eb) => secretEquals(eb, 'token_hash', values.token_hash))
            .execute();

          if (found.length !== 1)
            throw new Error(
              `DatabaseAccessTokens.create(): the token that was just stored was read back as ${found.length} rows, not one.`,
            );

          return found[0]!;
        })
      : await db
          .insertInto(this.#table)
          .values(values)
          .returning(['id', 'user_id', 'name', 'abilities', 'last_used_at', 'expires_at', 'created_at'])
          .executeTakeFirstOrThrow();
    const body = `${this.#prefix}${secret}`;

    return { plainText: `${body}${checksum(body)}`, token: toToken(row, this.#guard) };
  }

  async find(plainText: string): Promise<AccessToken | undefined> {
    if (typeof plainText !== 'string' || !plainText.startsWith(this.#prefix)) return undefined;
    // Whatever the app's prefix starts runs the same indexed query, found or not: a token with a `|` (the form issued before), a
    // mistyped one, a cut-off one and an unknown one cost the same and get the same answer. A string of the wrong shape is hashed
    // whole under a domain of its own, so it matches no row. The hash is not the sender's to choose, so finding it in the index
    // tells nothing about it.
    const parsed = parseAccessToken(plainText, this.#prefix);
    const row = await (
      await this.#db()
    )
      .selectFrom(this.#table)
      .select(['id', 'user_id', 'name', 'abilities', 'last_used_at', 'expires_at', 'created_at'])
      .where((eb) =>
        secretEquals(
          eb,
          'token_hash',
          parsed ? hashTokenIn(this.#domain, parsed.secret) : sha256(`${MALFORMED_DOMAIN}${plainText}`),
        ),
      )
      .executeTakeFirst();

    if (!row) return undefined;
    if (row.expires_at !== null && new Date(row.expires_at).getTime() <= this.#clock.now()) return undefined;

    return toToken(row, this.#guard);
  }

  async touch(token: AccessToken): Promise<void> {
    if (token.lastUsedAt !== null && this.#clock.now() - new Date(token.lastUsedAt).getTime() < 60_000) return;
    await (
      await this.#db()
    )
      .updateTable(this.#table)
      .set({ last_used_at: new Date(this.#clock.now()) })
      .where('id', '=', token.id)
      .execute();
  }

  async list(userId: AuthUserId): Promise<AccessToken[]> {
    const rows = await (
      await this.#db()
    )
      .selectFrom(this.#table)
      .select(['id', 'user_id', 'name', 'abilities', 'last_used_at', 'expires_at', 'created_at'])
      .where('user_id', '=', userId)
      .orderBy('id')
      .execute();

    return rows.map((row) => toToken(row, this.#guard));
  }

  async revoke(userId: AuthUserId, id: AccessTokenId): Promise<boolean> {
    const db = this.#withoutCheck();
    const result = await retryStatement(this.#connections, () =>
      db.deleteFrom(this.#table).where('id', '=', id).where('user_id', '=', userId).executeTakeFirst(),
    );

    return result.numDeletedRows > 0n;
  }

  async revokeAll(userId: AuthUserId): Promise<number> {
    const db = this.#withoutCheck(); // a driver the stores have no SQL for is refused before any work

    // MySQL: one `delete … where user_id = ?` can scan the table when the account owns most of it, and then locks the tokens of other accounts until the commit. The covering read
    // stays on the index of `user_id` that the kit's foreign key gives the table; the deletes go by id, in the id order of the read. Only database statements run, so the
    // transaction may run again after a deadlock where this call owns it. It takes the index entry before the row, `revoke()`, `prune()` and `revokeEveryone()` the row before the
    // entry, so they can deadlock over one row: those run again too (`retryStatement`).
    if (onMysql(this.#connections))
      return mysqlTransaction(this.#connections, async () => {
        const ids = (
          await db.selectFrom(this.#table).select('id').where('user_id', '=', userId).orderBy('id', 'asc').forUpdate().execute()
        ).map((token) => token.id);
        let deleted = 0;

        for (const id of ids)
          for (const result of await db.deleteFrom(this.#table).where('id', '=', id).where('user_id', '=', userId).execute())
            deleted += Number(result.numDeletedRows);

        return deleted;
      });

    // Other drivers: one delete. SQLite has one writer and no row locks. Postgres locks in the order of its plan, as do the foreign key cascade of a deleted account,
    // `prune()` and `revokeEveryone()`; without an index on `user_id` they all scan the table in the same order. An id order for this statement alone would differ from the
    // cascade's order and could deadlock with it.
    const result = await db.deleteFrom(this.#table).where('user_id', '=', userId).executeTakeFirst();

    return Number(result.numDeletedRows);
  }

  async revokeEveryone(): Promise<number> {
    const db = this.#withoutCheck();
    const result = await retryStatement(this.#connections, () => db.deleteFrom(this.#table).executeTakeFirst());

    return Number(result.numDeletedRows);
  }

  async prune(graceSeconds = 0): Promise<number> {
    const db = this.#withoutCheck();
    const limit = new Date(this.#clock.now() - graceSeconds * 1000);
    const result = await retryStatement(this.#connections, () =>
      db.deleteFrom(this.#table).where('expires_at', 'is not', null).where('expires_at', '<=', limit).executeTakeFirst(),
    );

    return Number(result.numDeletedRows);
  }

  /** The connection of a call that only removes what is stored (a row, or a remember-me token), which the table check never gates: a table it refuses must still let a password change, an account deletion and a sign-out end what is stored. */
  #withoutCheck() {
    return storeDatabase<{ [ACCESS_TOKEN_TABLE]: AccessTokenTable }>(this.#connections, 'The access-token store');
  }

  async #db() {
    const db = this.#withoutCheck();

    await this.#tables.pass();

    return db;
  }
}

/** Refuses options an untyped caller left out: a token without them would be allowed everything, or live forever. */
function checkOptions(options: unknown): AccessTokenOptions {
  const given = (typeof options === 'object' && options !== null ? options : {}) as Partial<
    Record<keyof AccessTokenOptions, unknown>
  >;

  if (!Array.isArray(given.abilities) || !given.abilities.every((ability) => typeof ability === 'string')) {
    throw new TypeError(
      "tokens.create() needs { abilities, expiresIn }: abilities is a list of strings (['*'] grants everything).",
    );
  }

  if (given.expiresIn === undefined)
    throw new TypeError(
      'tokens.create() needs { abilities, expiresIn }: expiresIn is a Duration, or null for a token that never expires.',
    );

  return given as unknown as AccessTokenOptions;
}

function toToken(
  row: {
    id: AccessTokenId;
    user_id: number | string;
    name: string;
    abilities: unknown;
    last_used_at: string | Date | null;
    expires_at: string | Date | null;
    created_at: string | Date;
  },
  guard?: string,
): AccessToken {
  const iso = (value: string | Date | null) => (value === null ? null : new Date(value).toISOString());
  const token: AccessToken & { guard?: string } = {
    id: row.id,
    userId: row.user_id as AuthUserId,
    name: row.name,
    abilities: Array.isArray(row.abilities) ? row.abilities.map(String) : [],
    lastUsedAt: iso(row.last_used_at),
    expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at)!,
    ...(guard === undefined ? {} : { guard }),
  };

  return guard === undefined ? token : brandGuardToken(token);
}

/** The tokens a package guard's store made: the object itself says so, whatever `guard` key a token of another store carries. */
const GUARD_TOKENS = new WeakSet<object>();

/**
 * Marks `token` as one made by a package guard's store, and returns it. The guard's `abilities()` accepts only these (with its own
 * `guard`), and the app's `abilities()` refuses them; a `guard` key alone proves nothing, since a store of the app's own may set one.
 */
function brandGuardToken<T extends object>(token: T): T {
  GUARD_TOKENS.add(token);

  return token;
}

/** Whether a package guard's store made `token`. @internal */
export function isGuardToken(token: unknown): boolean {
  return typeof token === 'object' && token !== null && GUARD_TOKENS.has(token);
}

/**
 * Whether `token` belongs to `guard`: a token a package guard's store made (by its brand, not by a `guard` key) with that guard's name,
 * or, for `guard === undefined`, a token of the app's own store.
 * @internal
 */
export function tokenOfGuard(token: unknown, guard: string | undefined): boolean {
  if (guard === undefined) return typeof token === 'object' && token !== null && !isGuardToken(token);

  return isGuardToken(token) && (token as { guard?: unknown }).guard === guard;
}

/** Whether `token` grants `ability` — `*` grants everything. */
export function tokenCan(token: Pick<AccessToken, 'abilities'>, ability: string): boolean {
  if (!Array.isArray(token.abilities)) throw new TypeError('tokenCan(): token.abilities must be a list of strings.');

  return token.abilities.includes('*') || token.abilities.includes(ability);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}
