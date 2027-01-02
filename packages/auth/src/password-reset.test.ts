import { ConsoleLogger, err, inTransaction, ok, resolveConfig, SystemClock, type Result } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { secret, type Connections } from '@marmeon/database';
import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { drivers, migratedConnections } from './__fixtures__/databases.ts';
import { expectUnchanged, optionsFor, setCases, setsOf, snapshot } from './__fixtures__/table-sets.ts';
import {
  DatabasePasswordResetTokens,
  PASSWORD_RESET_TABLE,
  PasswordBroker,
  PasswordResetTokenStore,
  type PasswordResetTokenTable,
} from './password-reset.ts';
import { AuthConfig } from './config.ts';
import { SessionFingerprints } from './fingerprint.ts';
import { PasswordHasher, type PasswordHash } from './hashing.ts';
import { ACCESS_TOKEN_TABLE, DatabaseAccessTokens, type AccessTokenStore } from './tokens.ts';
import { NewPassword } from './new-password.ts';
import { NO_LOGIN_LIMITS } from './test-helpers/login-limits.ts';
import { signInStore } from './test-helpers/stores.ts';
import type { AuthUser, AuthUserId, UserProvider } from './user.ts';
import { guardContext } from './test-helpers/guard-context.ts';

// Also runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();

  return { ...actual, createHash: vi.fn(actual.createHash), timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

/** A store of an app's own: it keeps its tokens in memory, and they are whatever `make` returns. */
class MemoryResets extends PasswordResetTokenStore {
  readonly rows = new Map<string, string>();
  readonly forgotten: string[] = [];

  readonly #make: () => string;

  constructor(make: () => string) {
    super();
    this.#make = make;
  }

  async create(email: string) {
    const value = this.#make();

    this.rows.set(email, value);

    return ok(value);
  }

  async consume(email: string, token: string) {
    if (this.rows.get(email) !== token) return err({ kind: 'invalid-token' } as const);
    this.rows.delete(email);

    return ok();
  }

  async forget(email: string) {
    this.forgotten.push(email);
    this.rows.delete(email);
  }

  async prune() {
    return 0;
  }

  async forgetEveryone() {
    return 0;
  }
}

function must<T>(result: Result<T, { readonly kind: string }>): T {
  if (!result.ok) throw new Error('expected an ok result');

  return result.value;
}

// Each case runs on a set of tables (the app's, then a prefixed one) with the other set holding a token of the same address, which must come out unchanged.
describe.each(setCases)('password reset on %s, on the %s tables', (driver, setName) => {
  const { own, other } = setsOf(setName);
  let before: string;
  let connections: Connections;
  let close: () => Promise<void>;
  let tokens: DatabasePasswordResetTokens;
  const rows = () =>
    connections
      .get<{ [PASSWORD_RESET_TABLE]: PasswordResetTokenTable }>()
      .selectFrom(own.passwordResets as typeof PASSWORD_RESET_TABLE)
      .select((eb) => ['email', secret(eb, 'token_hash')])
      .execute();

  const hasher = new PasswordHasher({
    driver: 'argon2id',
    argon2: { memory: 1024, time: 1, parallelism: 1 },
    scrypt: { cost: 10, blockSize: 8, parallelism: 1 },
  });
  const ada: AuthUser = { id: 1, name: 'Ada', email: 'ada@example.com' };
  let hash: PasswordHash;
  const forgotten: unknown[] = [];
  const events: object[] = [];
  const written: boolean[] = [];
  const cleared: (number | string)[] = [];
  const clearedChecks: (number | string)[] = [];
  let accountGone = false;
  let refuseWrites = false;
  // The account that holds Ada's address now: tests delete it and register the address again by changing these.
  const alanTwo: AuthUser = { ...ada, id: 2 };
  let account: AuthUser = ada;
  let sessionKey: string | null = null;
  let afterRead: (() => Promise<void>) | undefined;
  // What `updateSessionKey()` does: write, claim to write and not, or lose to a key written first.
  let keyWrite: 'writes' | 'forgets' | 'loses' = 'writes';
  const keyWrites: string[] = [];
  const keyExpected: unknown[] = [];
  let activeFingerprints: SessionFingerprints;
  let resets: PasswordResetTokenStore | undefined; // a store of the test's own, in place of the tables
  let claimable = false; // findById() answers with the account, as a provider that guards its write must read it
  const KEY = new Uint8Array(32).fill(7);
  const fingerprints = new SessionFingerprints({ key: KEY, previousKeys: [] });
  const PREVIOUS = new Uint8Array(32).fill(1);
  // A link for the account that holds the address now, made by hand around the store.
  const sealed = (value: string, under: SessionFingerprints = fingerprints) =>
    `${value}.${under.resetSeal(value, { user: account, passwordHash: hash, sessionKey })}`;
  const users: UserProvider = {
    findById: async () => (claimable && !accountGone ? { user: account, passwordHash: hash, sessionKey } : undefined),
    findForSignIn: async (email) => {
      const found = email === ada.email && !accountGone ? { user: account, passwordHash: hash, sessionKey } : undefined;
      const hook = afterRead;

      afterRead = undefined;
      await hook?.();

      return found;
    },
    updatePasswordHash: async (_id, next, options) => {
      if (refuseWrites) return false;
      // A provider that guards its write writes only over the key the caller read.
      if (options?.expectedSessionKey !== undefined && options.expectedSessionKey !== sessionKey) return false;
      hash = next;
      if (claimable && options?.sessionKey !== undefined) sessionKey = options.sessionKey;
      written.push(inTransaction());

      return true;
    },
    updateSessionKey: async (_id, key, expected) => {
      keyWrites.push(key);
      keyExpected.push(expected);
      if (keyWrite === 'forgets') return true;
      if (keyWrite === 'loses') {
        keyWrite = 'writes';
        sessionKey = 'x'.repeat(43); // another request wrote its key first

        return false;
      }

      if (expected !== undefined && expected !== sessionKey) return false;
      sessionKey = key;

      return true;
    },
    updateEverySessionKey: async () => ({ accounts: 0, sampleId: undefined }),
  };
  const signIns = signInStore({ endAll: async (id) => (forgotten.push(id), 0) });
  const logged: unknown[] = [];
  const logger = Object.assign(new ConsoleLogger(), {
    info: (message: string, context?: unknown) => void logged.push({ message, context }),
  });
  const broker = (
    revokeTokensOnPasswordChange = false,
    accessTokens: AccessTokenStore = apiTokens,
    endings?: { endAccount(scope: string): Promise<void> },
  ) =>
    new PasswordBroker(
      guardContext({
        users,
        passwordResets: resets ?? tokens,
        settings: { resetMinutes: 60, resetThrottleSeconds: 60 } as never,
        fingerprints: activeFingerprints,
        newPassword: new NewPassword(
          guardContext({
            accessTokens,
            settings: { revokeTokensOnPasswordChange } as never,
            signIns,
            connections,
            logger,
            ...(endings === undefined ? {} : { endings: endings as never }),
          }),
        ),
        signInThrottle: {
          ...NO_LOGIN_LIMITS,
          clearAccount: async (id: number | string) => void cleared.push(id),
          clearPasswordChecks: async (id: number | string) => void clearedChecks.push(id),
        } as never,
      }),
      hasher,
      { dispatch: async (event: object) => void events.push(event) } as never,
    );
  let apiTokens: DatabaseAccessTokens;

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver, undefined, undefined, true));
    tokens = new DatabasePasswordResetTokens(connections, new SystemClock(), optionsFor(own).passwordResets);
    apiTokens = new DatabaseAccessTokens(connections, { tokenPrefix: 'marmeon_' } as never, new SystemClock());
  }, 120_000);
  afterAll(() => close(), 60_000);
  beforeEach(async () => {
    await connections.get<any>().deleteFrom(own.passwordResets).execute();
    await connections.get<any>().deleteFrom(other.passwordResets).execute();
    await new DatabasePasswordResetTokens(connections, new SystemClock(), optionsFor(other).passwordResets).create(
      'ada@example.com',
      0,
    );
    before = await snapshot(connections, [other.passwordResets]);
    accountGone = false;
    refuseWrites = false;
    account = ada;
    sessionKey = 'k0';
    keyWrite = 'writes';
    keyWrites.length = 0;
    keyExpected.length = 0;
    afterRead = undefined;
    activeFingerprints = fingerprints;
    resets = undefined;
    claimable = false;
    hash = await hasher.make('old password');
    await connections.get<any>().deleteFrom(ACCESS_TOKEN_TABLE).execute();
    forgotten.length = 0;
    events.length = 0;
    written.length = 0;
    cleared.length = 0;
    clearedChecks.length = 0;
    logged.length = 0;
  });
  afterEach(async () => {
    vi.useRealTimers();
    expectUnchanged(before, await snapshot(connections, [other.passwordResets]));
  });

  it('stores one token per e-mail, only as a hash', async () => {
    const created = await tokens.create('ada@example.com', 0);
    const value = created.ok ? created.value : '';

    expect(value).toMatch(/^[\w-]{43}$/);
    await tokens.create('ada@example.com', 0); // replaces the first
    const stored = await rows();

    expect(stored).toHaveLength(1);
    expect(stored[0]!.token_hash).not.toBe(value);
    expect(JSON.stringify(await connections.get<any>().selectFrom(own.passwordResets).selectAll().execute())).not.toContain(
      value,
    );
  });

  it('resets the password with a fresh token, once — then drops the remember-me tokens', async () => {
    const created = await broker().createToken('ada@example.com');

    expect(created.ok && created.value).toMatchObject({ user: ada, token: expect.stringMatching(/^[\w-]{43}\.[\w-]{43}$/) });
    expect((await broker().reset('ada@example.com', created.ok ? created.value.token : '', 'new password')).ok).toBe(true);
    expect(await hasher.verify('new password', hash)).toBe(true);
    expect(forgotten).toEqual([1]);
    expect(cleared, 'the account takes passwords again').toEqual([1]);
    expect(events.map((event) => event.constructor.name)).toEqual(['PasswordReset']);
    // The same token a second time
    expect(await broker().reset('ada@example.com', created.ok ? created.value.token : '', 'another')).toStrictEqual(
      err({ kind: 'invalid-token' }),
    );
    expect(await hasher.verify('new password', hash)).toBe(true);
    expect([cleared, clearedChecks], 'a used token clears nothing').toEqual([[1], [1]]);
  });

  it('clears neither count for a reset inside a transaction that rolls back', async () => {
    const created = must(await broker().createToken('ada@example.com'));
    const marker = new Error('roll back');

    await expect(
      connections.transaction(async () => {
        expect((await broker().reset('ada@example.com', created.token, 'new password')).ok).toBe(true);

        throw marker;
      }),
    ).rejects.toBe(marker);
    expect(cleared).toEqual([]);
    expect(clearedChecks).toEqual([]);
  });

  it('clears both counts once for a reset inside a transaction, and only at its commit', async () => {
    const created = must(await broker().createToken('ada@example.com'));

    await connections.transaction(async () => {
      expect((await broker().reset('ada@example.com', created.token, 'new password')).ok).toBe(true);
      expect(cleared, 'not before the commit').toEqual([]);
      expect(clearedChecks, 'not before the commit').toEqual([]);
    });
    expect(cleared).toEqual([1]);
    expect(clearedChecks).toEqual([1]);
  });

  it('hands out value.seal: the store keeps the SHA-256 of the first part only', async () => {
    const created = must(await broker().createToken('ada@example.com'));

    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    const [value, seal] = created.token.split('.') as [string, string];
    const stored = await rows();

    expect(stored).toHaveLength(1);
    expect(stored[0]!.token_hash).toBe(createHash('sha256').update(value).digest('base64url'));
    expect(JSON.stringify(await connections.get<any>().selectFrom(own.passwordResets).selectAll().execute())).not.toContain(seal);
  });

  it('refuses a link written after the account it was made for was deleted and its address registered again', async () => {
    afterRead = async () => {
      await connections.transaction(() => tokens.forget('ada@example.com')); // the deletion commits after the read …
      account = alanTwo; // … and the address is registered again, with another id and key
      sessionKey = 'k2';
    };

    sessionKey = 'k1';
    // The broker read account 1 before the deletion, and writes its link after it.
    const created = must(await broker().createToken('ada@example.com'));

    expect(await rows(), 'the link was written after the deletion').toHaveLength(1);
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(written, 'no password was written').toEqual([]);
    expect(events).toEqual([]);
    expect(await rows(), 'the link is spent').toEqual([]);
    expect(await hasher.verify('old password', hash)).toBe(true);
    // The new account's own link works.
    const ownLink = must(await broker().createToken('ada@example.com'));

    expect(await broker().reset('ada@example.com', ownLink.token, 'new password')).toMatchObject({ ok: true, value: alanTwo });
    expect(await hasher.verify('new password', hash)).toBe(true);
  });

  it('refuses a link after the account got a new session key, and accepts it while id and key stay', async () => {
    sessionKey = 'k1';
    const kept = must(await broker().createToken('ada@example.com'));

    expect((await broker().reset('ada@example.com', kept.token, 'new password')).ok).toBe(true);
    await tokens.forget('ada@example.com');
    const created = must(await broker().createToken('ada@example.com'));

    sessionKey = 'k2';
    expect(await broker().reset('ada@example.com', created.token, 'newer password')).toStrictEqual(
      err({ kind: 'invalid-token' }),
    );
    expect(await rows(), 'spent').toEqual([]);
    expect(await hasher.verify('new password', hash)).toBe(true);
  });

  it('refuses a link of another account with the same session key', async () => {
    for (const key of ['k-one', 'same']) {
      await tokens.forget('ada@example.com');
      sessionKey = key;
      account = ada;
      const created = must(await broker().createToken('ada@example.com'));

      account = alanTwo;
      expect(await broker().reset('ada@example.com', created.token, 'new password'), `key ${key}`).toStrictEqual(
        err({ kind: 'invalid-token' }),
      );
    }

    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('gives an account without a session key one when its link is made, and the link works', async () => {
    sessionKey = null;
    claimable = true; // findById() hands the key back, as the contract says
    const created = must(await broker().createToken('ada@example.com'));

    expect(keyWrites).toHaveLength(1);
    expect(keyExpected, 'only over none').toEqual([null]);
    expect(sessionKey, 'the account has a key now').toBe(keyWrites[0]);
    expect(sessionKey).toMatch(/^[\w-]{43}$/);
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
  });

  it('writes no key for an account that has one', async () => {
    must(await broker().createToken('ada@example.com'));
    expect(keyWrites).toEqual([]);
    expect(sessionKey).toBe('k0');
  });

  it('writes no key when the request is throttled, on either path', async () => {
    must(await broker().createToken('ada@example.com'));
    await tokens.forget('ada@example.com');
    await tokens.create('ada@example.com', 0);
    sessionKey = null;
    expect(await broker().createToken('ada@example.com')).toStrictEqual(err({ kind: 'unavailable' }));
    expect(await broker().createTokenForTrustedCaller('ada@example.com')).toStrictEqual(err({ kind: 'throttled' }));
    expect(keyWrites).toEqual([]);
    expect(sessionKey).toBeNull();
  });

  it('throws A5 when the provider claims to write the key of an account without one and does not', async () => {
    sessionKey = null;
    keyWrite = 'forgets';
    claimable = true;
    await expect(broker().createToken('ada@example.com')).rejects.toThrow(/^\[marmeon:A5\]/);
  });

  it('seals the link over the key another request wrote first, and that link works', async () => {
    sessionKey = null;
    keyWrite = 'loses';
    claimable = true;
    const created = must(await broker().createToken('ada@example.com'));

    expect(sessionKey, 'the key of the other request stands').toBe('x'.repeat(43));
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
  });

  it('makes no link when a keyless account with another id holds the address after the conflict, and leaves no row', async () => {
    sessionKey = null;
    keyWrite = 'loses';
    afterRead = async () => {
      account = alanTwo;
    };

    expect(await broker().createTokenForTrustedCaller('ada@example.com')).toStrictEqual(err({ kind: 'not-found' }));
    expect(await rows()).toEqual([]);
  });

  it('makes no link when an account with the same id and another password hash holds the address after the conflict', async () => {
    sessionKey = null;
    keyWrite = 'loses';
    const other = await hasher.make('a password of the new account');

    afterRead = async () => {
      hash = other; // deleted and created again under the id, with a key of its own
    };

    expect(await broker().createTokenForTrustedCaller('ada@example.com')).toStrictEqual(err({ kind: 'not-found' }));
    expect(await rows()).toEqual([]);
    expect(hash).toBe(other);
  });

  it('still makes the link of an account without a password (an invitation) after the conflict', async () => {
    hash = null as never;
    sessionKey = null;
    keyWrite = 'loses';
    const created = must(await broker().createTokenForTrustedCaller('ada@example.com'));

    expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
  });

  it('keeps a link another request stored meanwhile for the account that holds the address now', async () => {
    sessionKey = null;
    keyWrite = 'loses';
    const original = users.findForSignIn;
    let reads = 0;
    let invitation = '';

    users.findForSignIn = async (email) => {
      reads += 1;
      if (reads === 2) {
        accountGone = true;
        invitation = must(await tokens.create(email, 0)); // an invitation replaces the row of the request
      }

      return original(email);
    };

    try {
      expect(await broker().createTokenForTrustedCaller('ada@example.com')).toStrictEqual(err({ kind: 'not-found' }));
    } finally {
      users.findForSignIn = original;
    }

    expect(await rows(), 'the invitation stays').toHaveLength(1);
    expect((await tokens.consume('ada@example.com', invitation, 3600)).ok).toBe(true);
  });

  it('removes its own row when the account is gone after the conflict', async () => {
    sessionKey = null;
    keyWrite = 'loses';
    const original = users.findForSignIn;
    let reads = 0;

    users.findForSignIn = async (email) => {
      reads += 1;
      if (reads === 2) accountGone = true;

      return original(email);
    };

    try {
      expect(await broker().createTokenForTrustedCaller('ada@example.com')).toStrictEqual(err({ kind: 'not-found' }));
      expect(await rows(), 'no link stays for the account that is gone').toEqual([]);
    } finally {
      users.findForSignIn = original;
    }
  });

  it('throws A5 naming the method called when the second read of the account hands no key back', async () => {
    const original = users.findForSignIn;
    let reads = 0;

    for (const call of ['createToken', 'createTokenForTrustedCaller'] as const) {
      sessionKey = null;
      keyWrite = 'loses';
      reads = 0;
      await tokens.forget('ada@example.com');
      users.findForSignIn = async (email) => {
        reads += 1;
        const found = await original(email);

        return reads === 2 && found ? { ...found, sessionKey: undefined as never } : found;
      };

      try {
        await expect(broker()[call]('ada@example.com')).rejects.toThrow(/returned no sessionKey/);
      } finally {
        users.findForSignIn = original;
      }
    }
  });

  it('names the method called in the A5 of a key the provider does not keep', async () => {
    for (const call of ['createToken', 'createTokenForTrustedCaller'] as const) {
      sessionKey = null;
      keyWrite = 'forgets';
      claimable = true;
      await tokens.forget('ada@example.com');
      await expect(broker()[call]('ada@example.com')).rejects.toThrow(
        new RegExp(`PasswordBroker\\.${call}\\(\\) stored a new key`),
      );
    }
  });

  it('refuses a link sealed over no key by an earlier version, and spends it', async () => {
    sessionKey = null;
    const value = must(await tokens.create('ada@example.com', 0));
    const key = new Uint8Array(hkdfSync('sha256', KEY, new Uint8Array(0), 'marmeon:auth-session', 32));
    const seal = createHmac('sha256', key)
      .update(`marmeon-auth-reset-v1:${JSON.stringify([value, '1', null])}`)
      .digest('base64url');

    expect(await broker().reset('ada@example.com', `${value}.${seal}`, 'new password')).toStrictEqual(
      err({ kind: 'invalid-token' }),
    );
    expect(await rows(), 'spent').toEqual([]);
    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('refuses a link whose account has no session key now, and spends it', async () => {
    const created = must(await broker().createToken('ada@example.com'));

    sessionKey = null;
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows(), 'spent').toEqual([]);
    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('refuses the bare value without a store call, and keeps the row', async () => {
    const value = must(await tokens.create('ada@example.com', 0));
    const consume = vi.spyOn(tokens, 'consume');

    try {
      expect(await broker().reset('ada@example.com', value, 'new password')).toStrictEqual(err({ kind: 'invalid-token' }));
      expect(consume).not.toHaveBeenCalled();
    } finally {
      consume.mockRestore();
    }

    expect(await rows()).toHaveLength(1);
    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('refuses a link whose seal has one character changed', async () => {
    const created = must(await broker().createToken('ada@example.com'));
    const last = created.token.at(-1)!;
    const forged = `${created.token.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`;

    expect(await broker().reset('ada@example.com', forged, 'new password')).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('accepts a seal made under a previous APP_KEY and refuses one made under an unrelated key', async () => {
    const previous = new SessionFingerprints({ key: PREVIOUS, previousKeys: [] });
    const rotated = new SessionFingerprints({ key: KEY, previousKeys: [PREVIOUS] });
    const unrelated = new SessionFingerprints({ key: new Uint8Array(32).fill(9), previousKeys: [] });
    const credentials = { user: ada, passwordHash: hash, sessionKey: 'k0' };
    const value = must(await tokens.create('ada@example.com', 0));

    expect(rotated.resetSealMatches(previous.resetSeal(value, credentials), value, credentials)).toBe(true);
    expect(await broker().reset('ada@example.com', sealed(value, unrelated), 'new password')).toStrictEqual(
      err({ kind: 'invalid-token' }),
    );
    expect(await hasher.verify('old password', hash)).toBe(true);
    const again = must(await tokens.create('ada@example.com', 0));

    expect(rotated.resetSealMatches(previous.resetSeal(again, credentials), again, credentials)).toBe(true);
    expect(unrelated.resetSealMatches(previous.resetSeal(again, credentials), again, credentials)).toBe(false);
  });

  it('throws for a provider whose session key is neither a string nor null, and writes no row', async () => {
    sessionKey = undefined as never;
    await expect(broker().createToken('ada@example.com')).rejects.toThrow(/^\[marmeon:A5\] auth: findForSignIn\(\)/);
    expect(await rows()).toEqual([]);
  });

  it('opens a link made under the previous APP_KEY through the broker once the key is rotated', async () => {
    activeFingerprints = new SessionFingerprints({ key: PREVIOUS, previousKeys: [] });
    const created = must(await broker().createToken('ada@example.com'));

    activeFingerprints = new SessionFingerprints({ key: KEY, previousKeys: [PREVIOUS] });
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
    expect(await hasher.verify('new password', hash)).toBe(true);
  });

  it('binds the seal to the value: the seal of one link does not open another link of the account', async () => {
    const first = must(await broker().createToken('ada@example.com'));
    const [valueA, sealA] = first.token.split('.') as [string, string];
    const valueB = must(await tokens.create('ada@example.com', 0));
    const credentials = { user: ada, passwordHash: hash, sessionKey };

    expect(fingerprints.resetSeal(valueA, credentials)).not.toBe(fingerprints.resetSeal(valueB, credentials));
    expect(await broker().reset('ada@example.com', `${valueB}.${sealA}`, 'new password')).toStrictEqual(
      err({ kind: 'invalid-token' }),
    );
    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('refuses a link whose account has a session key that is no string and no null now, and spends it', async () => {
    const created = must(await broker().createToken('ada@example.com'));

    sessionKey = undefined as never;
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows(), 'spent').toEqual([]);
    expect(written).toEqual([]);
  });

  it.each([
    ['the seal with a character more', (link: string) => `${link}x`],
    ['the seal with a character less', (link: string) => link.slice(0, -1)],
    ['a second dot and a short tail', (link: string) => `${link}.y`],
    ['no dot', (link: string) => link.split('.')[0]!],
    ['an empty seal', (link: string) => `${link.split('.')[0]}.`],
    ['an empty value', (link: string) => `.${link.split('.')[1]}`],
    ['nothing', () => ''],
  ])('refuses %s without asking the store, and keeps the row', async (_name, damage) => {
    const created = must(await broker().createToken('ada@example.com'));
    const consume = vi.spyOn(tokens, 'consume');

    try {
      expect(await broker().reset('ada@example.com', damage(created.token), 'new password')).toStrictEqual(
        err({ kind: 'invalid-token' }),
      );
      expect(consume).not.toHaveBeenCalled();
    } finally {
      consume.mockRestore();
    }

    expect(await rows()).toHaveLength(1);
  });

  it('works with a store of your own whose tokens are not 43 characters of base64url', async () => {
    resets = new MemoryResets(() => 'ab'.repeat(32)); // 64 hex-like characters
    const created = must(await broker().createToken('ada@example.com'));

    expect(created.token).toMatch(/^[a-z0-9]{64}\.[\w-]{43}$/);
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
    expect(await hasher.verify('new password', hash)).toBe(true);
  });

  it('works with a store of your own whose tokens look like selector.verifier', async () => {
    resets = new MemoryResets(() => 'selector01.verifier-0123456789');
    const created = must(await broker().createToken('ada@example.com'));

    expect(created.token).toMatch(/^selector01\.verifier-0123456789\.[\w-]{43}$/);
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
    expect(await hasher.verify('new password', hash)).toBe(true);
  });

  it('refuses the reset when the session key changes between the seal check and the write, and spends the link', async () => {
    claimable = true;
    sessionKey = 'k1';
    const created = must(await broker().createToken('ada@example.com'));

    // The key changes after the broker read the account: an ending lands while the new password is hashed.
    afterRead = async () => {
      sessionKey = 'k2';
    };

    expect(await broker().reset('ada@example.com', created.token, 'new password')).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(written, 'no hash was written').toEqual([]);
    expect(events).toEqual([]);
    expect(await rows(), 'the link is spent').toEqual([]);
    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('stands when the key moves after its guarded write (a later ending): the reset is not undone', async () => {
    claimable = true;
    sessionKey = 'k1';
    const created = must(await broker().createToken('ada@example.com'));
    const write = users.updatePasswordHash.bind(users);
    const wrap = vi.spyOn(users, 'updatePasswordHash').mockImplementation(async (id, next, options) => {
      const wrote = await write(id, next, options);

      sessionKey = 'k3'; // an ending lands right after the write

      return wrote;
    });

    try {
      expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
    } finally {
      wrap.mockRestore();
    }

    expect(await hasher.verify('new password', hash)).toBe(true);
  });

  it('answers invalid-token, not A5, when the account is deleted between the seal check and the write, and spends the link', async () => {
    claimable = true;
    sessionKey = 'k1';
    const created = must(await broker().createToken('ada@example.com'));

    afterRead = async () => {
      accountGone = true; // the provider now refuses the write and finds nobody
      refuseWrites = true;
    };

    const answer = await broker().reset('ada@example.com', created.token, 'new password');

    expect(answer).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows(), 'the link is spent').toEqual([]);
    expect(events).toEqual([]);
  });

  it('keeps the link spent when the reset runs in a transaction that returns the err', async () => {
    claimable = true;
    sessionKey = 'k1';
    const lost = must(await broker().createToken('ada@example.com'));

    afterRead = async () => {
      sessionKey = 'k2'; // the key changes before the write
    };

    expect(
      await connections.transaction(() => broker().reset('ada@example.com', lost.token, 'new password')),
      'a key lost before the write',
    ).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows()).toEqual([]);

    await tokens.forget('ada@example.com');
    const other = must(await broker().createToken('ada@example.com'));

    account = alanTwo; // a link of another account
    expect(
      await connections.transaction(() => broker().reset('ada@example.com', other.token, 'new password')),
      'a seal of another account',
    ).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows()).toEqual([]);
  });

  it('keeps the link when the new password cannot be hashed: it throws, and the same link works with a valid password', async () => {
    const created = must(await broker().createToken('ada@example.com'));

    for (const unhashable of ['x'.repeat(5000), 'lone \ud800 surrogate']) {
      await expect(broker().reset('ada@example.com', created.token, unhashable)).rejects.toThrow(/^\[marmeon:A2\]/);
    }

    expect(await rows()).toHaveLength(1);
    expect(await hasher.verify('old password', hash)).toBe(true);
    expect(await broker().reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
    expect(await hasher.verify('new password', hash)).toBe(true);
  });

  it('throws for an unhashable password with an invalid link just as with a valid one, so the error does not tell the link apart', async () => {
    const created = must(await broker().createToken('ada@example.com'));
    const throwing = async (email: string, value: string) =>
      broker()
        .reset(email, value, 'x'.repeat(5000))
        .then(
          () => 'resolved',
          (error: Error) => error.message,
        );
    const valid = await throwing('ada@example.com', created.token);

    expect(valid).toMatch(/^\[marmeon:A2\]/);
    expect(await throwing('ada@example.com', 'a-wrong-token')).toBe(valid);
    expect(await throwing('nobody@example.com', created.token)).toBe(valid);
  });

  it('is no success when the provider writes nothing: it throws A5 and fires no event', async () => {
    const before = hash;
    const created = must(await broker().createToken('ada@example.com'));

    claimable = true; // the account is there, with the key the link was sealed against: a refusal is a fault of the provider
    refuseWrites = true;
    await expect(broker().reset('ada@example.com', created.token, 'new password')).rejects.toThrow(
      /^\[marmeon:A5\] NewPassword: UserProvider\.updatePasswordHash\(\) answered false although the account still has the session key passed as expectedSessionKey/,
    );
    expect(hash).toBe(before);
    expect(events.map((event) => event.constructor.name)).not.toContain('PasswordReset');
    expect([cleared, clearedChecks], 'the old password stands: nothing is cleared').toEqual([[], []]);
  });

  it('keeps the API tokens when the provider writes nothing: the revocation rolls back with the refused write', async () => {
    const token = await apiTokens.create(1, 'cli', { abilities: ['*'], expiresIn: null });
    const created = must(await broker(true).createToken('ada@example.com'));

    claimable = true; // the account is there, with the key the link was sealed against: a refusal is a fault of the provider
    refuseWrites = true;
    await expect(broker(true).reset('ada@example.com', created.token, 'new password')).rejects.toThrow(
      /^\[marmeon:A5\] NewPassword: UserProvider\.updatePasswordHash\(\) answered false although/,
    );
    expect(await apiTokens.find(token.plainText), 'the token is still valid').toBeDefined();
    expect(events.map((event) => event.constructor.name)).not.toContain('PasswordReset');
  });

  it('revokes every API token of the user with AUTH_REVOKE_TOKENS_ON_PASSWORD_CHANGE=true — in the transaction of the new hash, and says so', async () => {
    const adas = [
      await apiTokens.create(1, 'cli', { abilities: ['*'], expiresIn: null }),
      await apiTokens.create(1, 'ci', { abilities: ['*'], expiresIn: null }),
    ];
    const alans = await apiTokens.create(2, 'cli', { abilities: ['*'], expiresIn: null });
    const created = must(await broker(true).createToken('ada@example.com'));

    expect(await broker(true).reset('ada@example.com', created.token, 'new password')).toMatchObject({ ok: true, value: ada });
    const valid = await Promise.all(adas.map(async ({ plainText }) => (await apiTokens.find(plainText)) !== undefined));

    expect(valid, `Ada's tokens still valid: ${JSON.stringify(valid)}`).toEqual([false, false]);
    expect(await apiTokens.find(alans.plainText), "another user's token").toBeDefined();
    expect(written, 'the new hash was written outside the transaction').toEqual([true]);
    expect(events).toEqual([expect.objectContaining({ user: ada, revokedTokens: 2 })]);
    expect(logged).toEqual([{ message: expect.stringContaining('API tokens'), context: { user: 1, tokens: 2, via: 'reset' } }]);

    // Without the option, the tokens stay valid.
    const kept = await apiTokens.create(1, 'kept', { abilities: ['*'], expiresIn: null });
    const again = sealed(must(await tokens.create('ada@example.com', 0)));

    expect(await broker().reset('ada@example.com', again, 'newer password')).toMatchObject({ ok: true, value: ada });
    expect(await apiTokens.find(kept.plainText), 'revoked without the option').toBeDefined();
  });

  it('a reset still dispatches PasswordReset and tells the live streams when nothing can be logged', async () => {
    const down = (): never => {
      throw new Error('log sink down');
    };
    const info = vi.spyOn(logger, 'info').mockImplementation(down);
    const error = vi.spyOn(logger, 'error').mockImplementation(down);
    const heard: string[] = [];

    try {
      const created = must(await broker(true).createToken('ada@example.com'));

      expect(
        await broker(true, apiTokens, { endAccount: async (scope) => void heard.push(scope) }).reset(
          'ada@example.com',
          created.token,
          'new password',
        ),
      ).toMatchObject({ ok: true, value: ada });
      expect(info, 'the revocation was logged, and the log threw').toHaveBeenCalled();
      expect(events).toEqual([expect.objectContaining({ user: ada })]);
      expect(heard).toHaveLength(1);
      // The streams cannot be told either, and the error cannot be logged: the reset stands.
      const again = sealed(must(await tokens.create('ada@example.com', 0)));

      events.length = 0;
      expect(
        await broker(true, apiTokens, { endAccount: () => Promise.reject(new Error('stream hub down')) }).reset(
          'ada@example.com',
          again,
          'newer password',
        ),
      ).toMatchObject({ ok: true, value: ada });
      expect(error).toHaveBeenCalled();
      expect(events).toEqual([expect.objectContaining({ user: ada })]);
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });

  it('a failed revocation rolls the transaction back — every token stays valid', async () => {
    const adas = [await apiTokens.create(1, 'cli', { abilities: ['*'], expiresIn: null })];
    const failing: AccessTokenStore = Object.assign(Object.create(apiTokens) as AccessTokenStore, {
      revokeAll: async (userId: AuthUserId) => {
        await apiTokens.revokeAll(userId);
        throw new Error('the revocation failed after its delete');
      },
    });
    const created = must(await broker(true).createToken('ada@example.com'));

    await expect(broker(true, failing).reset('ada@example.com', created.token, 'new password')).rejects.toThrow(
      'the revocation failed',
    );
    expect(await apiTokens.find(adas[0]!.plainText), 'the delete of the failed transaction was kept').toBeDefined();
    expect(events).toEqual([]);
    // This provider keeps its hashes outside the database's transaction: the revocation comes first, so a failed one writes no hash.
    expect(await hasher.verify('old password', hash), 'a new hash next to live tokens').toBe(true);
  });

  it('compares the token even when the address has no row, so the work does not show whether it has a link', async () => {
    const created = must(await tokens.create('ada@example.com', 0));
    const compare = vi.mocked(timingSafeEqual);
    const hash = vi.mocked(createHash);
    const counted = async (email: string, token: string) => {
      compare.mockClear();
      hash.mockClear();
      expect(await tokens.consume(email, token, 3600)).toEqual(err({ kind: 'invalid-token' }));

      return { compares: compare.mock.calls.length, hashes: hash.mock.calls.length };
    };
    const withRow = await counted('ada@example.com', 'A'.repeat(43));
    const withoutRow = await counted('nobody@example.com', created);

    expect(withRow.compares).toBeGreaterThan(0);
    expect(withRow.hashes).toBeGreaterThan(0);
    expect(withoutRow, 'the same hashing and comparing without a row').toEqual(withRow);
  });

  it('an expired token, another e-mail’s token, a guessed token, a malformed one — all one answer', async () => {
    const created = must(await broker().createToken('ada@example.com'));
    const invalid = err({ kind: 'invalid-token' });
    const answers = [
      await broker().reset('alan@example.com', created.token, 'x'.repeat(8)), // another e-mail
      await broker().reset('ada@example.com', 'A'.repeat(43), 'x'.repeat(8)), // guessed
      await broker().reset('ada@example.com', 'not a token', 'x'.repeat(8)), // malformed
    ];

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    answers.push(await broker().reset('ada@example.com', created.token, 'x'.repeat(8))); // expired …
    expect(await rows()).toEqual([]); // … and gone
    for (const answer of answers) {
      expect(answer).toStrictEqual(invalid);
      expect(Object.keys((answer as { error: object }).error)).toEqual(['kind']); // no field says which case it was
    }

    expect(await hasher.verify('old password', hash)).toBe(true);
  });

  it('keeps the deletion of an expired token inside a transaction that returns the err', async () => {
    const value = must(await tokens.create('ada@example.com', 0));

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    const answer = await connections.transaction(() => tokens.consume('ada@example.com', value, 3600));

    expect(answer).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows()).toEqual([]);
  });

  it('deletes an expired token only for the right token: a wrong one writes nothing and gets the same answer', async () => {
    const value = must(await tokens.create('ada@example.com', 0));
    const stored = await rows();

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    const invalid = err({ kind: 'invalid-token' });

    expect(await tokens.consume('ada@example.com', 'A'.repeat(43), 3600)).toStrictEqual(invalid);
    expect(await rows(), 'a wrong token leaves the expired row').toEqual(stored);
    expect(await tokens.consume('ada@example.com', value, 3600)).toStrictEqual(invalid);
    expect(await rows(), 'the right token removes it').toEqual([]);
  });

  it('answers a wrong token without touching the row', async () => {
    await tokens.create('ada@example.com', 0);
    expect(await connections.transaction(() => tokens.consume('ada@example.com', 'A'.repeat(43), 3600))).toStrictEqual(
      err({ kind: 'invalid-token' }),
    );
    expect(await rows()).toHaveLength(1);
  });

  it('gives an unknown e-mail and a throttled one the same answer, and throttles new links per e-mail', async () => {
    const unavailable = err({ kind: 'unavailable' });

    expect(await broker().createToken('nobody@example.com')).toStrictEqual(unavailable);
    expect((await broker().createToken('ada@example.com')).ok).toBe(true);
    const throttled = await broker().createToken('ada@example.com'); // within 60 s

    expect(throttled).toStrictEqual(unavailable);
    expect(Object.keys((throttled as { error: object }).error)).toEqual(['kind']);
    expect(await tokens.create('ada@example.com', 60)).toStrictEqual(err({ kind: 'throttled' }));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    expect((await broker().createToken('ada@example.com')).ok).toBe(true);
  });

  it('tells a trusted caller an unknown address from a throttled one', async () => {
    expect(await broker().createTokenForTrustedCaller('nobody@example.com')).toStrictEqual(err({ kind: 'not-found' }));
    const first = must(await broker().createTokenForTrustedCaller('ada@example.com'));
    const throttled = await broker().createTokenForTrustedCaller('ada@example.com'); // within 60 s

    expect(throttled).toStrictEqual(err({ kind: 'throttled' }));
    expect(Object.keys((throttled as { error: object }).error)).toEqual(['kind']);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    const second = must(await broker().createTokenForTrustedCaller('ada@example.com'));

    expect(first.user).toBe(ada);
    expect(first.token).not.toBe(second.token);
    expect((await broker().reset('ada@example.com', second.token, 'a new password')).ok).toBe(true);
  });

  it('shares one throttle with createToken(), and createToken() still answers unavailable for both', async () => {
    const unavailable = err({ kind: 'unavailable' });

    must(await broker().createToken('ada@example.com'));
    expect(await broker().createTokenForTrustedCaller('ada@example.com')).toStrictEqual(err({ kind: 'throttled' }));
    await connections.get<any>().deleteFrom(own.passwordResets).execute();
    must(await broker().createTokenForTrustedCaller('ada@example.com'));
    const publicAnswer = await broker().createToken('ada@example.com');

    expect(publicAnswer).toStrictEqual(unavailable);
    expect(Object.keys((publicAnswer as { error: object }).error)).toEqual(['kind']);
    expect(await broker().createToken('nobody@example.com')).toStrictEqual(unavailable);
  });

  it('an unknown address writes no row and never reaches the store, on either path', async () => {
    const create = vi.spyOn(tokens, 'create');

    try {
      await broker().createToken('nobody@example.com');
      await broker().createTokenForTrustedCaller('nobody@example.com');
      expect(create).not.toHaveBeenCalled();
      expect(await rows()).toEqual([]);
    } finally {
      create.mockRestore();
    }
  });

  it('keeps the used-up token gone when the account vanished, inside a transaction that returns the err', async () => {
    const created = must(await broker().createToken('ada@example.com'));

    accountGone = true;
    const answer = await connections.transaction(() => broker().reset('ada@example.com', created.token, 'x'.repeat(8)));

    expect(answer).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows()).toEqual([]);
  });

  it('names every error kind', async () => {
    const consumed = await tokens.consume('ada@example.com', 'A'.repeat(43), 3600);
    const reset = await broker().reset('ada@example.com', 'A'.repeat(43), 'x'.repeat(8));
    const asked = await broker().createToken('nobody@example.com');
    const unknown = await broker().createTokenForTrustedCaller('nobody@example.com');

    await tokens.create('ada@example.com', 0);
    const created = await tokens.create('ada@example.com', 60);
    const soon = await broker().createTokenForTrustedCaller('ada@example.com');
    const seen: string[] = [];

    if (!consumed.ok) {
      switch (consumed.error.kind) {
        case 'invalid-token':
          seen.push('consume');
          break;
        default:
          consumed.error.kind satisfies never;
      }
    }

    if (!reset.ok) {
      switch (reset.error.kind) {
        case 'invalid-token':
          seen.push('reset');
          break;
        default:
          reset.error.kind satisfies never;
      }
    }

    if (!asked.ok) {
      switch (asked.error.kind) {
        case 'unavailable':
          seen.push('createToken');
          break;
        default:
          asked.error.kind satisfies never;
      }
    }

    for (const trusted of [unknown, soon]) {
      if (!trusted.ok) {
        switch (trusted.error.kind) {
          case 'not-found':
          case 'throttled':
            seen.push(`trusted:${trusted.error.kind}`);
            break;
          default:
            trusted.error satisfies never;
        }
      }
    }

    if (!created.ok) {
      switch (created.error.kind) {
        case 'throttled':
          seen.push('create');
          break;
        default:
          created.error.kind satisfies never;
      }
    }

    expect(seen).toEqual(['consume', 'reset', 'createToken', 'trusted:not-found', 'trusted:throttled', 'create']);
  });

  it('uses a token only once even when two resets race', async () => {
    const created = must(await broker().createToken('ada@example.com'));
    const value = created.token.split('.')[0]!;
    const results = await Promise.all([
      tokens.consume('ada@example.com', value, 3600),
      tokens.consume('ada@example.com', value, 3600),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it('counts AUTH_RESET_MINUTES and AUTH_RESET_THROTTLE_SECONDS in minutes and seconds, from the configuration', async () => {
    const config = (await resolveConfig([AuthConfig], { AUTH_RESET_MINUTES: '1', AUTH_RESET_THROTTLE_SECONDS: '30' })).get(
      AuthConfig,
    ) as AuthConfig;
    const clock = new TestClock();

    clock.freeze(Date.now());
    const timed = new DatabasePasswordResetTokens(connections, clock, optionsFor(own).passwordResets);
    const timedBroker = new PasswordBroker(
      guardContext({
        users,
        passwordResets: timed,
        settings: config,
        fingerprints,
        newPassword: new NewPassword(
          guardContext({
            accessTokens: apiTokens,
            settings: { revokeTokensOnPasswordChange: false } as never,
            signIns,
            connections,
            logger,
          }),
        ),
        signInThrottle: NO_LOGIN_LIMITS as never,
      }),
      hasher,
      { dispatch: async () => {} } as never,
    );

    const fresh = must(await timedBroker.createToken('ada@example.com'));

    clock.travel({ seconds: 29 });
    expect((await timedBroker.createToken('ada@example.com')).ok, '29 s: inside the pause').toBe(false);
    clock.travel({ seconds: 2 });
    const second = must(await timedBroker.createToken('ada@example.com'));

    expect(second.token, '31 s: a new token').not.toBe(fresh.token);

    clock.travel({ seconds: 59 });
    expect((await timedBroker.reset('ada@example.com', second.token, 'new password')).ok, '59 s: accepted').toBe(true);

    const late = must(await timedBroker.createToken('ada@example.com'));

    clock.travel({ seconds: 61 });
    expect(await timedBroker.reset('ada@example.com', late.token, 'newer password'), '61 s: refused').toStrictEqual(
      err({ kind: 'invalid-token' }),
    );
  });
  it('forgetEveryone() and prune() delete the tokens of their own table only, and count them', async () => {
    must(await tokens.create('ada@example.com', 0));
    expect(await tokens.prune(3600), 'nothing is old yet').toBe(0);
    expect(await tokens.prune(-1), 'everything is older than a negative age').toBe(1);
    must(await tokens.create('ada@example.com', 0));
    must(await tokens.create('bob@example.com', 0));
    expect(await tokens.forgetEveryone()).toBe(2);
    expect(await rows()).toEqual([]);
    await tokens.forget('ada@example.com');
  });

  const noNumbers: [string, unknown][] = [
    ['NaN', Number.NaN],
    ['undefined', undefined],
    ['a string that is no number', '1h'],
    ['an object', {}],
  ];
  const refusal = (call: string, name: string) =>
    new TypeError(`DatabasePasswordResetTokens.${call}() needs ${name} to be a number of seconds.`);
  const timedTokens = () => {
    const clock = new TestClock();

    clock.freeze(Date.now());

    return { clock, timed: new DatabasePasswordResetTokens(connections, clock, optionsFor(own).passwordResets) };
  };

  it.each(noNumbers)('consume() rejects %s and keeps the token', async (_name, age) => {
    const { clock, timed } = timedTokens();
    const token = must(await timed.create('ada@example.com', 0));

    clock.travel({ days: 400 });
    await expect(timed.consume('ada@example.com', token, age as number)).rejects.toThrow(refusal('consume', 'maxAgeSeconds'));
    expect(await rows()).toHaveLength(1);
    expect(await timed.consume('ada@example.com', token, 3600)).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await rows()).toEqual([]);
  });

  it.each(noNumbers)('consume() rejects %s for a malformed token and an unknown address alike', async (_name, age) => {
    const expected = refusal('consume', 'maxAgeSeconds');

    await expect(tokens.consume('ada@example.com', 'malformed', age as number)).rejects.toThrow(expected);
    await expect(tokens.consume('nobody@example.com', 'a'.repeat(43), age as number)).rejects.toThrow(expected);
  });

  it.each(noNumbers)('create() rejects %s and sends no second token', async (_name, pause) => {
    const first = must(await tokens.create('ada@example.com', 0));

    await expect(tokens.create('ada@example.com', pause as number)).rejects.toThrow(refusal('create', 'throttleSeconds'));
    expect((await tokens.consume('ada@example.com', first, 3600)).ok).toBe(true);
  });

  it.each(noNumbers)('prune() rejects %s', async (_name, age) => {
    must(await tokens.create('ada@example.com', 0));
    await expect(tokens.prune(age as number)).rejects.toThrow(refusal('prune', 'maxAgeSeconds'));
    expect(await rows()).toHaveLength(1);
  });

  it.each([
    ['3600', true],
    [0.5, true],
    [Number.POSITIVE_INFINITY, true],
    [0, false],
    [-1, false],
  ])('consume() still takes %s as the age of a fresh token', async (age, accepted) => {
    const { timed } = timedTokens();
    const token = must(await timed.create('ada@example.com', 0));

    expect((await timed.consume('ada@example.com', token, age as number)).ok).toBe(accepted);
  });
});

describe.each(drivers)('DatabasePasswordResetTokens on a table of its own on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  const count = async (table: string) => (await connections.get<any>().selectFrom(table).selectAll().execute()).length;

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver, undefined, undefined, true));
  }, 120_000);
  afterAll(() => close(), 60_000);
  beforeEach(async () => {
    await connections.get<any>().deleteFrom(PASSWORD_RESET_TABLE).execute();
    await connections.get<any>().deleteFrom('office_password_reset_tokens').execute();
  });

  it('keeps its tokens in the table it was given and leaves the app table empty', async () => {
    const office = new DatabasePasswordResetTokens(connections, new SystemClock(), { table: 'office_password_reset_tokens' });
    const created = await office.create('a@b.example', 60);

    expect(created.ok).toBe(true);
    expect(await count('office_password_reset_tokens')).toBe(1);
    expect(await count(PASSWORD_RESET_TABLE)).toBe(0);
    expect((await office.consume('a@b.example', created.ok ? created.value : '', 3600)).ok).toBe(true);
    expect(await count('office_password_reset_tokens')).toBe(0);
  });

  it('does not find a token of the app table for the same address', async () => {
    const app = new DatabasePasswordResetTokens(connections, new SystemClock());
    const office = new DatabasePasswordResetTokens(connections, new SystemClock(), { table: 'office_password_reset_tokens' });
    const created = await app.create('a@b.example', 60);
    const token = created.ok ? created.value : '';

    expect(await office.consume('a@b.example', token, 3600)).toStrictEqual(err({ kind: 'invalid-token' }));
    expect(await count(PASSWORD_RESET_TABLE)).toBe(1);
    expect((await office.create('a@b.example', 60)).ok, 'no throttle from the app table').toBe(true);
    await office.forget('a@b.example');
    expect(await count(PASSWORD_RESET_TABLE), 'forgetting an address touches its own table only').toBe(1);
    expect((await app.consume('a@b.example', token, 3600)).ok).toBe(true);
  });

  it('refuses a table name that is not plain', () => {
    expect(() => new DatabasePasswordResetTokens(connections, new SystemClock(), { table: 'x;drop' })).toThrow(TypeError);
  });
});
