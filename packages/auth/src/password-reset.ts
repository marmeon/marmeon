import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { afterCommit, Clock, commitAnyway, ContainerError, err, EventDispatcher, ok, type Result } from '@marmeon/core';
import { Connections, secret, secretEquals, type Secret } from '@marmeon/database';
import { mysqlTransaction, onMysql, textKey } from './mysql.ts';
import { CUSTOM_TABLE_MIGRATION, KIT_MIGRATION, StoreTableCheck, storeDatabase } from './store-drivers.ts';
import { PasswordReset } from './events.ts';
import { assertHashable, Hasher } from './hashing.ts';
import { AccountClaimLost, type NewPassword } from './new-password.ts';
import { dispatchForGuard, GuardContext } from './guard-context.ts';
import type { DeviceCookie } from './sign-in-throttle.ts';
import { assertTableName } from './table-names.ts';
import { rotateSessionKey } from './account-sessions.ts';
import { assertSignInFinder, idOf, type AuthUser, type Credentials, type UserProvider } from './user.ts';
import { isNoNumber, withCode } from '@marmeon/core/internal';

/** The table the app's migration creates (`make:auth` writes it) — see {@link PasswordResetTokenTable}. */
export const PASSWORD_RESET_TABLE = 'password_reset_tokens';

/**
 * The columns {@link DatabasePasswordResetTokens} needs — the `password_reset_tokens` migration `make:auth` writes into
 * `modules/auth/migrations/` creates them (the token only as its SHA-256, a `secret()` column).
 */
export interface PasswordResetTokenTable {
  email: string;
  token_hash: Secret<string>;
  created_at: string | Date;
}

/** The columns readiness waits for on `password_reset_tokens`. */
export const PASSWORD_RESET_COLUMNS = [
  'email',
  'token_hash',
  'created_at',
] as const satisfies readonly (keyof PasswordResetTokenTable)[];

/**
 * Reset tokens: one per e-mail, stored only as SHA-256 (256 random bits need no slow hash),
 * used once, valid for a while.
 *
 * Your own store extends this class and implements every method; none has a default, and a member added later has one only if it is
 * not security-relevant. See `docs/authentication.md#your-own-stores`.
 */
export abstract class PasswordResetTokenStore {
  /** A mark without meaning: only a subclass fits the type, so a store that merely `implements` this contract does not compile. */
  readonly #contract = true;

  /** Refuses to be built itself: the container builds an unbound abstract key as an empty object, which would fail much later. */
  constructor() {
    if (new.target === PasswordResetTokenStore)
      throw new ContainerError(
        withCode(
          'K1',
          `PasswordResetTokenStore is abstract: bind a store with container.singleton(PasswordResetTokenStore, YourStore).`,
        ),
        { reason: 'unbound', key: 'PasswordResetTokenStore', path: [] },
      );
  }

  /** A new token for `email`, replacing an older one — an `err` of kind `throttled` while the last one is younger than `throttleSeconds`. */
  abstract create(email: string, throttleSeconds: number): Promise<Result<string, { readonly kind: 'throttled' }>>;
  /**
   * Uses `token` up if it is the current token of `email` and younger than `maxAgeSeconds`; otherwise an `err` of kind `invalid-token`
   * — one kind for a malformed, unknown, wrong and expired token on purpose. Do the same work with and without a row. Compare the token before its age, so a wrong token writes
   * nothing; the deletion of an expired right token must commit even inside a transaction that returns the err (`commitAnyway`).
   */
  abstract consume(
    email: string,
    token: string,
    maxAgeSeconds: number,
  ): Promise<Result<void, { readonly kind: 'invalid-token' }>>;
  abstract forget(email: string): Promise<void>;
  /** Deletes every token older than `maxAgeSeconds` — expired ones nobody used (`marmeon auth:prune-tokens`). How many. */
  abstract prune(maxAgeSeconds: number): Promise<number>;
  /** Deletes every token, valid or not (`AccountSessions.endEveryone()`): a link that was mailed before a leak must not work after it. How many. */
  abstract forgetEveryone(): Promise<number>;
}

/**
 * @internal
 * Deletes the reset link of `user`'s account, under the address as stored and as the sign-in form normalizes it (`createToken()` is
 * called with the latter). Nothing for an account without an address. The contract cannot tell whether a link existed.
 */
export async function forgetResetLinks(store: PasswordResetTokenStore, user: object): Promise<void> {
  const email = (user as { email?: unknown }).email;

  if (typeof email !== 'string' || email === '') return;
  await store.forget(email);
  const normalized = email.trim().toLowerCase();

  if (normalized !== email) await store.forget(normalized);
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** The seal of a link: 43 base64url characters. */
const SEAL = /^[A-Za-z0-9_-]{43}$/;

/** No age is ever younger or older than `NaN`: such seconds would never throttle and never expire a token. */
function assertSeconds(value: unknown, call: 'create' | 'consume' | 'prune', name: 'throttleSeconds' | 'maxAgeSeconds'): void {
  if (isNoNumber(value)) throw new TypeError(`DatabasePasswordResetTokens.${call}() needs ${name} to be a number of seconds.`);
}

/** The default {@link PasswordResetTokenStore}, on the app's `password_reset_tokens` table (or the one named by `table`). `create()`, `consume()` and `prune()` reject with a `TypeError` for seconds that do not convert to a number, such as `NaN`. On MySQL an address that is not a string throws a `TypeError`: see `docs/authentication.md#mysql`. */
export class DatabasePasswordResetTokens extends PasswordResetTokenStore {
  readonly #connections: Connections;
  readonly #clock: Clock;
  readonly #table: typeof PASSWORD_RESET_TABLE;
  readonly #tables: StoreTableCheck;

  /** @internal Built by the container. `table`: the table of the tokens (default `password_reset_tokens`, a plain lower-case name). */
  constructor(connections: Connections, clock: Clock, options: { readonly table?: string } = {}) {
    super();
    this.#connections = connections;
    this.#clock = clock;
    // The statements are typed on the default name; the name given here is checked and reaches them as an identifier only.
    this.#table = assertTableName(
      'DatabasePasswordResetTokens',
      options.table ?? PASSWORD_RESET_TABLE,
    ) as typeof PASSWORD_RESET_TABLE;
    this.#tables = new StoreTableCheck(connections, 'the password-reset store', [
      {
        table: this.#table,
        migration: this.#table === PASSWORD_RESET_TABLE ? KIT_MIGRATION : CUSTOM_TABLE_MIGRATION,
        unique: [{ columns: ['email'], why: 'a new reset link replaces the older one of the address' }],
      },
    ]);
  }

  /** @internal The table the tokens are in; the readiness check waits for it. */
  get table(): string {
    return this.#table;
  }

  async create(email: string, throttleSeconds: number): Promise<Result<string, { readonly kind: 'throttled' }>> {
    assertSeconds(throttleSeconds, 'create', 'throttleSeconds');
    const db = await this.#db();

    textKey(this.#connections, email, 'The e-mail address of a reset link');
    const existing = await db.selectFrom(this.#table).select('created_at').where('email', '=', email).executeTakeFirst();

    if (existing && this.#clock.now() - new Date(existing.created_at).getTime() < throttleSeconds * 1000)
      return err({ kind: 'throttled' });
    const value = randomBytes(32).toString('base64url');
    // The ambient transaction: `db` joins it — and inside a caller's transaction this becomes a savepoint.
    const replace = async () => {
      await db.deleteFrom(this.#table).where('email', '=', email).execute();
      await db
        .insertInto(this.#table)
        .values({ email, token_hash: sha256(value), created_at: new Date(this.#clock.now()) })
        .execute();
    };

    // MySQL: read committed, so that two requests for one address do not lock the gap of a row neither has yet, and a deadlock runs again.
    await (onMysql(this.#connections) ? mysqlTransaction(this.#connections, replace) : this.#connections.transaction(replace));

    return ok(value);
  }

  async consume(email: string, value: string, maxAgeSeconds: number): Promise<Result<void, { readonly kind: 'invalid-token' }>> {
    assertSeconds(maxAgeSeconds, 'consume', 'maxAgeSeconds');
    if (!TOKEN.test(value)) return err({ kind: 'invalid-token' }); // malformed: no query
    const db = await this.#db();

    textKey(this.#connections, email, 'The e-mail address of a reset link');
    const hash = sha256(value);
    const row = await db
      .selectFrom(this.#table)
      .select((eb) => [secret(eb, 'token_hash'), 'created_at'])
      .where('email', '=', email)
      .executeTakeFirst();

    if (!row) {
      // The same hash and compare as with a row, so the work does not time whether the address has a link; the result is discarded.
      equal(hash, NO_ROW_HASH);

      return err({ kind: 'invalid-token' });
    }

    // The token before the age: a wrong token writes nothing, so an expired row's deletion cannot time whether the address has a link.
    if (!equal(hash, row.token_hash)) return err({ kind: 'invalid-token' });
    if (this.#clock.now() - new Date(row.created_at).getTime() >= maxAgeSeconds * 1000) {
      await this.forget(email);

      return commitAnyway(err({ kind: 'invalid-token' })); // the deletion stays when an ambient transaction would roll back an err
    }

    // Used up — conditionally, so two requests with the same token cannot both succeed.
    const deleted = await db
      .deleteFrom(this.#table)
      .where('email', '=', email)
      .where((eb) => secretEquals(eb, 'token_hash', row.token_hash))
      .executeTakeFirst();

    return deleted.numDeletedRows > 0n ? ok() : err({ kind: 'invalid-token' });
  }

  async forget(email: string): Promise<void> {
    textKey(this.#connections, email, 'The e-mail address of a reset link');
    await this.#withoutCheck().deleteFrom(this.#table).where('email', '=', email).execute();
  }

  async forgetEveryone(): Promise<number> {
    return Number((await this.#withoutCheck().deleteFrom(this.#table).executeTakeFirst()).numDeletedRows);
  }

  async prune(maxAgeSeconds: number): Promise<number> {
    assertSeconds(maxAgeSeconds, 'prune', 'maxAgeSeconds');
    const result = await this.#withoutCheck()
      .deleteFrom(this.#table)
      .where('created_at', '<=', new Date(this.#clock.now() - maxAgeSeconds * 1000))
      .executeTakeFirst();

    return Number(result.numDeletedRows);
  }

  /** The connection of a call that only removes what is stored (a row, or a remember-me token), which the table check never gates: a table it refuses must still let a password change, an account deletion and a sign-out end what is stored. */
  #withoutCheck() {
    return storeDatabase<{ [PASSWORD_RESET_TABLE]: PasswordResetTokenTable }>(this.#connections, 'The password-reset store');
  }

  async #db() {
    const db = this.#withoutCheck();

    await this.#tables.pass();

    return db;
  }
}

/**
 * The session key `reset()` stored, by the user object it answered. The link led to this key and no later one, so a device cookie
 * for this object is handed out over no other. The object is the identity: a reset and its cookie may run on two brokers. `null`: two
 * resets answered one object, so the two browsers cannot be told apart and neither gets a cookie.
 */
const RESET_KEYS = new WeakMap<object, string | null>();

/**
 * "Forgot password": a token for a known e-mail — sent by mail, never shown — and the reset with it. After a reset every
 * remember-me token of the user is gone and every session ends; with `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true` every API
 * token too. Make the token in a job, so the request answers the same, in the same time, whether the e-mail has an account
 * or not. See `docs/passwords.md#asking-for-a-link`.
 */
export class PasswordBroker {
  readonly #guard: GuardContext;
  readonly #hasher: Hasher;
  readonly #events: EventDispatcher;

  /** @internal Built by the container. */
  constructor(guard: GuardContext, hasher: Hasher, events: EventDispatcher) {
    this.#guard = guard;
    this.#hasher = hasher;
    this.#events = events;
  }

  /**
   * A token (`<value>.<seal>`; it opens only the account it was made for, while that account keeps its session key: see `docs/passwords.md#the-link`) for `email` (trimmed and lower-case, as the starter kit's `SendPasswordResetLinkRequest` makes it: the store keys links by it, and ending sessions or a new password deletes the link under that form), or an `err` of kind `unavailable`. There is one kind for an unknown e-mail and for
   * one within `AUTH_RESET_THROTTLE_SECONDS` of the last token, so the answer never tells whether an account exists. A trusted caller that must tell the two apart uses `createTokenForTrustedCaller()`. An account without a session key gets one when its link is made. Throws when `findForSignIn()` returns a `sessionKey` that is neither a string nor `null`.
   */
  async createToken(email: string): Promise<Result<{ user: AuthUser; token: string }, { readonly kind: 'unavailable' }>> {
    const issued = await this.#issue(email, 'PasswordBroker.createToken()');

    // Rebuilt, never forwarded: one kind, so the answer never tells whether an account exists.
    return issued.ok ? issued : err({ kind: 'unavailable' });
  }

  /**
   * Like `createToken()` (its token is sealed to the account just the same), but tells an address without an account (`not-found`) from one whose last link is too young (`throttled`). Its answer must never reach a response of a public form or of an API anyone can call, since it tells whether an account exists. Pass the address trimmed and in lower case, as for `createToken()`: links are stored and deleted under that form. See `docs/passwords.md#from-a-trusted-caller`. An account without a session key gets one, as for `createToken()`. Throws like `createToken()` for a `sessionKey` that is neither a string nor `null`.
   */
  async createTokenForTrustedCaller(
    email: string,
  ): Promise<Result<{ user: AuthUser; token: string }, { readonly kind: 'not-found' } | { readonly kind: 'throttled' }>> {
    return this.#issue(email, 'PasswordBroker.createTokenForTrustedCaller()');
  }

  async #issue(
    email: string,
    caller: string,
  ): Promise<Result<{ user: AuthUser; token: string }, { readonly kind: 'not-found' } | { readonly kind: 'throttled' }>> {
    const users = this.#guard.users();

    assertSignInFinder(users);
    const found = await users.findForSignIn(email);

    if (!found) return err({ kind: 'not-found' });
    if (!validSessionKey(found.sessionKey))
      throw new TypeError(
        withCode(
          'A5',
          "auth: findForSignIn() must return the account's `sessionKey` as a string, or `null` when it has none: a reset link is sealed to it. " +
            'See docs/authentication.md#the-user-type-and-where-users-come-from.',
        ),
      );
    const created = await this.#guard.passwordResets().create(email, this.#guard.settings.resetThrottleSeconds);

    if (!created.ok) return err({ kind: 'throttled' });
    const bound = await this.#keyed(users, email, found, caller);

    if (bound === undefined) {
      // The account this request read is gone or was replaced: no link may leave for it. Only this request's own row goes, so it does
      // not throttle the new account's first link, and a link stored meanwhile for that account (an invitation) stays.
      await this.#guard.passwordResets().consume(email, created.value, this.#guard.settings.resetMinutes * 60);

      return err({ kind: 'not-found' });
    }

    return ok({ user: found.user, token: `${created.value}.${this.#guard.fingerprints.resetSeal(created.value, bound)}` });
  }

  /**
   * The account with a session key a link can be sealed to. An account that has none gets one: the write is a compare-and-set over
   * `null` only, so an anonymous request can never replace a key, and an account without a key has no live binding to end. Another
   * request that wrote first wins, and its key is the one the link is sealed to. `undefined` when the account is gone, another one holds its
   * address now, the provider's two reads disagree (no key after a lost write) or its password hash changed.
   */
  async #keyed(users: UserProvider, email: string, found: Credentials, caller: string): Promise<Credentials | undefined> {
    if (found.sessionKey !== null) return found;
    const rotated = await rotateSessionKey(users, idOf(found.user), null, caller);

    if (rotated.kind === 'rotated') {
      // The row read back after the write is the account that was read: a new one under the same id, written before, holds our key now.
      const { read } = rotated;

      if (read === undefined || read.sessionKey !== rotated.key || read.passwordHash !== found.passwordHash) return undefined;

      return { ...found, sessionKey: rotated.key };
    }

    const again = await users.findForSignIn(email);

    // The same account, not one created under its id meanwhile: its password hash is the one this request read (none equals none).
    if (
      again === undefined ||
      again.sessionKey === null ||
      String(idOf(again.user)) !== String(idOf(found.user)) ||
      again.passwordHash !== found.passwordHash
    )
      return undefined;
    if (typeof again.sessionKey !== 'string')
      throw new Error(
        withCode(
          'A5',
          `auth: ${users.constructor.name}.findForSignIn() returned no sessionKey, but findById() returns one for this account. ` +
            'Hand the stored key back from both methods (see docs/authentication.md#the-user-type-and-where-users-come-from).',
        ),
      );

    return again;
  }

  /**
   * The device cookie for the browser that just completed a reset (`user` is what `reset()` answered), signed over the account's new
   * session key — or `undefined` when `AUTH_DEVICE_COOKIE_DAYS` is `0`, the account is gone, or the key that reset stored was replaced
   * since or rolled back, or two resets answered the same object. Pass the very object `reset()` answered: a cookie for another one is
   * not tied to the reset, it is for the key of the account as it is now. Set it with
   * `ctx.cookies.set(cookie.name, cookie.value, cookie.options)`: it keeps this browser past the account's daily ceiling of password
   * sign-ins. See `docs/authentication.md#limits-on-password-sign-ins`.
   */
  async deviceCookie(user: AuthUser): Promise<DeviceCookie | undefined> {
    const credentials = await this.#guard.users().findById(idOf(user) as never);
    const proven = RESET_KEYS.get(user);

    if (!credentials || (proven !== undefined && (proven === null || credentials.sessionKey !== proven))) return undefined;

    return this.#guard.signInThrottle.issueDevice(credentials);
  }

  /**
   * Sets `password` if `token` (`<value>.<seal>`) belongs to `email`, to the account it was made for (its id and session key still the same), and is unused and fresh: `ok` with the user. One answer — an `err` of
   * kind `invalid-token` — for an unknown e-mail and a wrong, used or expired token, or a link not sealed to this account (malformed, made for an account that is gone, has a new session key or has none now), so the answer never tells whether an account exists. With
   * `AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true`, or when the address is not confirmed (`email_verified_at` is `null`), every API token
   * of the user is revoked in the transaction of the new hash. A completed reset starts the account's count of password sign-ins and
   * password checks over, not that of second-factor codes; inside a transaction of yours it does so at the commit.
   */
  async reset(email: string, value: string, password: string): Promise<Result<AuthUser, { readonly kind: 'invalid-token' }>> {
    const users = this.#guard.users();

    this.#guard.newPassword().assertReady(); // before the token is spent
    assertSignInFinder(users);
    assertHashable(password); // before the token is spent, for every request alike: a password that cannot be hashed must not use the link up
    // The store's token is passed on as it is: it ends at the last dot (the seal has none, so any token of a store fits).
    const dot = value.lastIndexOf('.');
    const part = value.slice(0, dot);
    const seal = value.slice(dot + 1);

    if (dot < 1 || !SEAL.test(seal)) return err({ kind: 'invalid-token' }); // malformed, or a link without a seal: no store call
    const consumed = await this.#guard.passwordResets().consume(email, part, this.#guard.settings.resetMinutes * 60);

    if (!consumed.ok) return consumed; // as the store made it: an expired token's deletion keeps its commitAnyway
    const found = await users.findForSignIn(email);

    // The link opens the account it was issued for, not whichever one holds the address now (it may have been deleted and registered again).
    if (!found || typeof found.sessionKey !== 'string' || !this.#guard.fingerprints.resetSealMatches(seal, part, found))
      return commitAnyway(err({ kind: 'invalid-token' })); // the token is used up for good
    const hash = await this.#hasher.make(password);
    let stored: Awaited<ReturnType<NewPassword['store']>>;

    try {
      // The key the seal was checked against guards the write: a key that changed since (an ending landed during the hashing) refuses it.
      stored = await this.#guard.newPassword().store(users, idOf(found.user), hash, 'reset', found.user, found.sessionKey);
    } catch (error) {
      if (error instanceof AccountClaimLost) return commitAnyway(err({ kind: 'invalid-token' })); // the token is used up for good

      throw error;
    }

    const { revoked, failure } = stored;

    // Before the event, so that a listener asking for the device cookie gets the same answer.
    RESET_KEYS.set(found.user, RESET_KEYS.has(found.user) ? null : stored.sessionKey);

    // The owner is back in: the account takes passwords again, if guesses had shut it (best effort: the reset already stands).
    // The password checks counted so far were guesses at the replaced password, from sessions this reset ended (a request already
    // running can still finish one). Cleared at the commit, so a rollback on the same connection keeps the old password and its
    // counts; one on another connection keeps the counts beside the new password, the safe side. A check between the new hash and this
    // clearing is forgotten with the rest.
    await afterCommit(async () => {
      await this.#guard.signInThrottle.clearAccount(idOf(found.user));
      await this.#guard.signInThrottle.clearPasswordChecks(idOf(found.user));
    });
    if (failure !== undefined) throw failure.error; // a listener of the factors' removal threw: the reset stands, the caller is told
    await dispatchForGuard(this.#guard, this.#events, new PasswordReset(found.user, revoked));

    return ok(found.user);
  }
}

function validSessionKey(key: unknown): boolean {
  return key === null || typeof key === 'string';
}

/** Stands in for a stored hash (43 base64url characters, like `sha256()`'s) when an address has no row. */
const NO_ROW_HASH = 'A'.repeat(43);

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);

  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}
