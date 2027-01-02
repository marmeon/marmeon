import { Auth, AuthConfig, combineFactors, TwoFactorState, UserProvider, type SecondFactor } from '@marmeon/auth';
import { APP_PASSKEY_STORE } from '@marmeon/auth/internal';
import { PasskeyServiceProvider, PasskeyStore } from '@marmeon/auth/passkeys';
import { Clock, Container, EventDispatcher, Logger, SystemClock } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { AesGcmEncrypter, generateKey } from '@marmeon/encryption';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, migratedConnections } from '../__fixtures__/databases.ts';
import { OAuthProviders } from '../registry.ts';
import { marked } from '../test-helpers/social-accounts.ts';
import { SocialAccountsConfig } from './config.ts';
import { SocialAccountUnlinked } from './events.ts';
import { SocialAccountsServiceProvider } from './provider.ts';
import { SocialAccounts } from './social-accounts.ts';
import { SocialAccountStore } from './store.ts';

// Also runs on MySQL: the variable MARMEON_TEST_MYSQL_URL of `pnpm test:mysql`; this mention selects the file for it.

const PASSKEYS = {
  name: 'passkeys',
  migrations: new URL('../../../auth/src/__fixtures__/passkeys-hash/', import.meta.url),
};

/** An app's own state that reads nothing and answers what it is told. */
class Reports extends TwoFactorState {
  readonly #factors: readonly SecondFactor[];

  constructor(factors: readonly SecondFactor[]) {
    super();
    this.#factors = factors;
  }

  async factors(): Promise<readonly SecondFactor[]> {
    return this.#factors;
  }

  async enabledSince(): Promise<Date | undefined> {
    return undefined;
  }

  async removeAll(): Promise<void> {}
}

/** An app's own state around the framework's store: nothing tells from outside what it is made of. */
class Wrapped extends TwoFactorState {
  readonly #store: TwoFactorState;

  constructor(store: TwoFactorState) {
    super();
    this.#store = store;
  }

  factors(userId: number | string) {
    return this.#store.factors(userId);
  }

  enabledSince(userId: number | string) {
    return this.#store.enabledSince(userId);
  }

  removeAll(userId: number | string) {
    return this.#store.removeAll(userId);
  }
}

interface Options {
  /** Whether `PasskeyServiceProvider` is registered. Default `true`. */
  readonly passkeys?: boolean;
  readonly state?: (store: PasskeyStore) => TwoFactorState;
  readonly passwordHash?: string;
  /** Nobody is signed in. */
  readonly guest?: boolean;
}

describe.each(drivers)('SocialAccounts.unlink() and passkeys on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let social: SocialAccountStore;
  let passkeys: PasskeyStore;
  let events: object[];
  const db = () => connections.get<any>();

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver, [PASSKEYS]));
  });
  afterAll(() => close());
  beforeEach(async () => {
    for (const table of ['passkeys', 'social_accounts', 'users']) await db().deleteFrom(table).execute();
    for (const id of [1, 2]) await db().insertInto('users').values({ id }).execute();
    const encrypter = new AesGcmEncrypter(Buffer.from(generateKey().replace('base64:', ''), 'base64'));

    social = new SocialAccountStore(connections, new SystemClock(), encrypter, { registration: true, storeTokens: false });
    passkeys = new PasskeyStore(connections, new SystemClock());
    events = [];
    await social.create(1, marked('link', {}, '1'));
  });

  /** `SocialAccounts` of user 1 as the providers build it: the account has one link, at a provider that is not active. */
  function app(options: Options = {}) {
    const container = new Container();

    new SocialAccountsServiceProvider().register(container);
    if (options.passkeys !== false) new PasskeyServiceProvider().register(container);

    const user = options.guest ? undefined : { id: 1 };
    const instances = new Map<unknown, unknown>([
      [Auth, { user: async () => user, id: async () => user?.id, passwordRecentlyConfirmed: () => true }],
      [UserProvider, { findById: async () => ({ user, passwordHash: options.passwordHash ?? null, sessionKey: null }) }],
      [SocialAccountStore, social],
      [PasskeyStore, passkeys],
      [OAuthProviders, new OAuthProviders([])],
      [SocialAccountsConfig, { registration: true, storeTokens: false }],
      [AuthConfig, { privateRegistration: true }],
      [Connections, connections],
      [EventDispatcher, { dispatch: async (event: object) => void events.push(event) }],
      [Clock, new SystemClock()],
      [Logger, {}],
    ]);

    for (const [key, value] of instances) container.bind(key as never, () => value);
    container.bind(TwoFactorState, (c) => (options.state ?? ((store) => combineFactors(store)))(c.make(PasskeyStore)));

    return {
      container,
      unlink: () => container.createScope().make(SocialAccounts).unlink('github'),
      usable: () => container.createScope().make(SocialAccounts).hasUsablePasskey(),
    };
  }

  async function passkey(userId = 1, credentialId = 'cred-1') {
    const created = await passkeys.create({
      userId,
      userHandle: `handle-${userId}`,
      credentialId,
      publicKey: 'key',
      algorithm: -7,
      signCount: 0,
      transports: ['internal'],
      aaguid: '00000000-0000-0000-0000-000000000000',
      backupEligible: true,
      backedUp: false,
      name: 'Laptop',
    });

    if (!created.ok) throw new Error('duplicate');

    return created.value;
  }

  async function suspended(userId = 1, credentialId = 'cred-1') {
    const record = await passkey(userId, credentialId);

    expect(await passkeys.suspend(record.id)).toBe(true);

    return record;
  }

  const linked = async () => (await social.forUser(1)).map((record) => record.provider);

  async function expectRefused(unlink: () => Promise<unknown>) {
    expect(await unlink()).toEqual({ ok: false, error: { kind: 'last-method' } });
    expect(await linked()).toEqual(['github']);
    expect(events).toEqual([]);
  }

  async function expectUnlinked(unlink: () => Promise<unknown>) {
    expect(await unlink()).toEqual({ ok: true, value: undefined });
    expect(await linked()).toEqual([]);
    expect(events).toEqual([expect.any(SocialAccountUnlinked)]);
  }

  it('refuses when the only thing left is a suspended passkey, which stays a second factor', async () => {
    await suspended();
    expect(await passkeys.factors(1)).toEqual(['passkey']);
    await expectRefused(app().unlink);
  });

  it('unlinks while a passkey that is not suspended remains next to a suspended one', async () => {
    await suspended();
    await passkey(1, 'cred-2');
    await expectUnlinked(app().unlink);
  });

  it('refuses when every passkey is suspended', async () => {
    await suspended(1, 'cred-1');
    await suspended(1, 'cred-2');
    await expectRefused(app().unlink);
  });

  it('unlinks once the suspended passkey was released', async () => {
    const record = await suspended();
    const { unlink } = app();

    await expectRefused(unlink);
    expect(await passkeys.release(1, record.id)).toBe(true);
    await expectUnlinked(unlink);
  });

  it("does not count another user's usable passkey", async () => {
    await suspended();
    await passkey(2, 'cred-2');
    await expectRefused(app().unlink);
  });

  it("asks the store behind an app's own state that wraps it", async () => {
    await suspended();
    await expectRefused(app({ state: (store) => new Wrapped(store) }).unlink);
  });

  it("counts the passkey an app's own state reports where PasskeyServiceProvider is not registered", async () => {
    await expectUnlinked(app({ passkeys: false, state: () => new Reports(['passkey']) }).unlink);
  });

  it("lets the framework's store decide over an app's own state where PasskeyServiceProvider is registered", async () => {
    await expectRefused(app({ state: () => new Reports(['passkey']) }).unlink);
  });

  it('refuses when the state reports no passkey, whatever the store holds', async () => {
    await passkey();
    await expectRefused(app({ state: () => new Reports([]) }).unlink);
  });

  interface Row {
    readonly name: string;
    readonly stored: () => Promise<unknown>;
    readonly options: Options;
    readonly expected: boolean;
  }

  const rows: Row[] = [
    { name: 'only a suspended passkey', stored: () => suspended(), options: {}, expected: false },
    {
      name: 'a suspended passkey next to a usable one',
      stored: async () => {
        await suspended();
        await passkey(1, 'cred-2');
      },
      options: {},
      expected: true,
    },
    {
      name: "another user's usable passkey",
      stored: async () => {
        await suspended();
        await passkey(2, 'cred-2');
      },
      options: {},
      expected: false,
    },
    {
      name: "an app's own state without PasskeyServiceProvider",
      stored: async () => {},
      options: { passkeys: false, state: () => new Reports(['passkey']) },
      expected: true,
    },
    {
      name: "an app's own state with PasskeyServiceProvider and an empty store",
      stored: async () => {},
      options: { state: () => new Reports(['passkey']) },
      expected: false,
    },
    {
      name: 'a silent state and a stored passkey',
      stored: () => passkey(),
      options: { state: () => new Reports([]) },
      expected: false,
    },
  ];

  it.each(rows)('answers hasUsablePasskey() as unlink() decides: $name', async ({ stored, options, expected }) => {
    await stored();
    const { usable, unlink } = app(options);

    expect(await usable()).toBe(expected);
    await (expected ? expectUnlinked(unlink) : expectRefused(unlink));
  });

  it('does not count a password', async () => {
    await suspended();
    const { usable, unlink } = app({ passwordHash: 'hash' });

    expect(await usable()).toBe(false);
    await expectUnlinked(unlink);
  });

  it('answers false for a guest and asks nobody', async () => {
    class Unasked extends Reports {
      override async factors(): Promise<readonly SecondFactor[]> {
        throw new Error('the state was asked');
      }
    }

    const { container, usable } = app({ guest: true, state: () => new Unasked([]) });

    container.bind(APP_PASSKEY_STORE, () => {
      throw new Error('the passkey store was asked');
    });
    expect(await usable()).toBe(false);
  });

  it('never asks the passkey store while a password remains', async () => {
    const { container, unlink } = app({ passwordHash: 'hash' });

    container.bind(APP_PASSKEY_STORE, () => {
      throw new Error('the passkey store was asked');
    });
    await expectUnlinked(unlink);
  });
});
