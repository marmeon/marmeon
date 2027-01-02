import { AccountSessions, AuthServiceProvider, Auth, UserProvider, type AuthUserId, type PasswordHash } from '@marmeon/auth';
import { CacheServiceProvider } from '@marmeon/cache';
import {
  ConsoleLogger,
  createApplication,
  defineModule,
  afterCommit,
  EventDispatcher,
  Logger,
  type Application,
  type Container,
  type ServiceProvider,
} from '@marmeon/core';
import { Connections, DatabaseServiceProvider, Migrator, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { FetchServiceProvider } from '@marmeon/fetch';
import { Controller, defineRoutes, everyone, HttpServiceProvider } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, SessionServiceProvider } from '@marmeon/session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { drivers, MYSQL_URL, PGSQL_URL } from '../__fixtures__/databases.ts';
import { OAuthServiceProvider } from '../provider.ts';
import { definition, providerBringing } from '../test-helpers/app.ts';
import { marked } from '../test-helpers/social-accounts.ts';
import { SocialAccountLinked, SocialAccountUnlinked } from './events.ts';
import { SocialAccountsServiceProvider } from './provider.ts';
import { SocialAccounts } from './social-accounts.ts';
import { SocialAccountStore, removeLinkById } from './store.ts';
import { SocialUserProvider } from './users.ts';

// The cases on MySQL run in `pnpm test:mysql`, which sets MARMEON_TEST_MYSQL_URL.

// The real `removeLinkById`, wrapped so that a test can make the take-out of a link fail.
vi.mock('./store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./store.ts')>();

  return { ...actual, removeLinkById: vi.fn(actual.removeLinkById) };
});

// The users table of the auth package's own tests, and a `social_accounts` table without a foreign key: the state in which a deleted
// user's rows stay behind (an app with string ids, an app that deleted the row some other way).
const AUTH_TABLES = new URL('../../../auth/src/__fixtures__/migrations/', import.meta.url);
const WITHOUT_FOREIGN_KEY = new URL('../__fixtures__/no-foreign-key/', import.meta.url);

interface Account {
  id: number;
  email: string;
  key: string | null;
}

/** The app's users, in memory; the row of `users` the links would point at is not what decides whether an account exists. */
class Users {
  readonly accounts = new Map<number, Account>();

  #credentials(account: Account | undefined) {
    return (
      account && {
        user: { id: account.id, email: account.email, email_verified_at: new Date() },
        passwordHash: null as PasswordHash | null,
        sessionKey: account.key,
      }
    );
  }

  /** The account, or the row as a transaction that has not committed its delete still shows it. */
  #find(id: number) {
    return this.accounts.get(Number(id)) ?? (hooks.snapshot?.id === Number(id) ? hooks.snapshot : undefined);
  }

  async findById(id: number) {
    return this.#credentials(this.#find(id));
  }

  async findForSignIn(email: string) {
    return this.#credentials([...this.accounts.values()].find((account) => account.email === email));
  }

  async updateSessionKey(id: number, key: string, expected: string | null | undefined) {
    const account = this.#find(id);

    if (account === undefined || (expected !== undefined && account.key !== expected)) return false;
    account.key = key;

    return true;
  }

  async updateEverySessionKey() {
    return { accounts: 0, sampleId: undefined };
  }
}

const users = new Users();
const hooks = {
  lookups: 0,
  /** Runs after the commit of the link, before the check that follows it. */
  afterLinkCommit: undefined as undefined | (() => Promise<void>),
  /** Whether that hook ran: a race test that never reached it proves nothing. */
  fired: false,
  /** The lookup that throws (1 is the first, 2 the one in the transaction of the link, 3 the one after its commit). */
  throwAt: undefined as undefined | number,
  /** What the lookups read while a transaction of the app that deleted the account is still open: the row as it was. */
  snapshot: undefined as undefined | Account,
  /** The lookup of the app answers that the address is not verified. */
  unverified: false,
  /** Runs after `signIn()` inside the app's transaction answered, before that transaction commits. */
  beforeOuterCommit: undefined as undefined | (() => Promise<void>),
  /** What the app logged at `error`. */
  errors: [] as string[],
};
/** The way this app compares addresses: trimmed and in lower case. */
const sameAddress = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

class TestAppProvider implements ServiceProvider {
  register(container: Container): void {
    container.bind(UserProvider, () => users as never);
    container.bind(
      SocialUserProvider,
      () =>
        ({
          findByEmail: async (email: string) => {
            const found = hooks.snapshot ?? [...users.accounts.values()].find((account) => sameAddress(account.email, email));

            hooks.lookups += 1;
            if (hooks.lookups === hooks.throwAt) throw new Error('lookup failed');
            // The second look is the check inside the transaction of the link, after the insert: what the hook does lands after the commit.
            if (hooks.lookups === 2)
              afterCommit(async () => {
                hooks.fired = true;
                await hooks.afterLinkCommit?.();
              });

            return (
              found &&
              sameAddress(found.email, email) && {
                user: { id: found.id, email: found.email, email_verified_at: new Date() },
                emailVerified: !hooks.unverified,
              }
            );
          },
          create: async () => ({ ok: false, error: { kind: 'duplicate' } }),
          emailConfirmed: async () => true,
        }) as never,
    );
  }
}

class SignInWithProvider extends Controller {
  readonly #auth: Auth;
  readonly #accounts: SocialAccounts;
  constructor(auth: Auth, accounts: SocialAccounts) {
    super();
    this.#auth = auth;
    this.#accounts = accounts;
  }

  async handle() {
    // The provider hands no address: an identity nobody has linked ends in `email-required`, and a linked one signs its owner in.
    const outcome = await this.#accounts.signIn(marked('sign-in', { id: 'gh-7', email: null }));

    return { outcome: outcome.ok ? outcome.value.kind : outcome.error.kind, signedInAs: (await this.#auth.id()) ?? null };
  }
}

class SignInByAddress extends Controller {
  readonly #auth: Auth;
  readonly #accounts: SocialAccounts;
  constructor(auth: Auth, accounts: SocialAccounts) {
    super();
    this.#auth = auth;
    this.#accounts = accounts;
  }

  async handle() {
    // Nobody has linked `gh-new`: the provider vouches for the address of account 7, which is how the link is made.
    const outcome = await this.#accounts.signIn(marked('sign-in', { id: 'gh-new', email: 'user7@example.com' }));

    return { outcome: outcome.ok ? outcome.value.kind : outcome.error.kind, signedInAs: (await this.#auth.id()) ?? null };
  }
}

class SignInByAddressInTransaction extends Controller {
  readonly #accounts: SocialAccounts;
  readonly #connections: Connections;
  constructor(accounts: SocialAccounts, connections: Connections) {
    super();
    this.#accounts = accounts;
    this.#connections = connections;
  }

  async handle() {
    return this.#connections.transaction(async () => {
      const outcome = await this.#accounts.signIn(marked('sign-in', { id: 'gh-new', email: 'user7@example.com' })).then(
        (result) => (result.ok ? result.value.kind : result.error.kind),
        (error: unknown) => String(error),
      );

      await hooks.beforeOuterCommit?.();

      return { outcome };
    });
  }
}

const routes = defineRoutes((Root) => {
  Root.authorize(everyone).post('/sign-in-by-address', SignInByAddress);
  Root.authorize(everyone).post('/sign-in-with-provider', SignInWithProvider);
  Root.authorize(everyone).post('/sign-in-by-address-in-transaction', SignInByAddressInTransaction);
});

describe.each(drivers)(
  'AccountSessions.forget() deletes the linked provider accounts of the forgotten account on %s',
  (driver) => {
    let app: Application;
    let dropDatabase = async () => {};
    let store: SocialAccountStore;
    let kernel: ReturnType<typeof createHttpKernel>;

    const connections = () => app.container.make(Connections);
    const accounts = () => app.container.createScope().make(AccountSessions);
    /** An account in the app's users and in `users`, linked to the provider identity `gh-<id>`. */
    const add = async (id: number) => {
      users.accounts.set(id, { id, email: `user${id}@example.com`, key: null });
      await sql`insert into users (id) values (${id})`.execute(connections().get());
      await store.create(id as AuthUserId, marked('link', { id: `gh-${id}`, email: `user${id}@example.com` }));
    };
    const linked = async (id: number) => (await store.forUser(id as AuthUserId)).length;
    const signInWithProvider = async (path = '/sign-in-with-provider') => {
      const response = await kernel.request(path, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: '{}',
        redirect: 'manual',
      });

      return (await response.json()) as { outcome: string; signedInAs: unknown };
    };
    /** What the app does for a deleted account: no cascade here, the row of `users` and the account go, then `forget()`. */
    const remove = async (id: number) => {
      users.accounts.delete(id);
      await sql`delete from users where id = ${id}`.execute(connections().get());
    };

    beforeEach(async () => {
      users.accounts.clear();
      hooks.lookups = 0;
      hooks.afterLinkCommit = undefined;
      hooks.fired = false;
      hooks.throwAt = undefined;
      hooks.snapshot = undefined;
      hooks.errors.length = 0;
      hooks.unverified = false;
      hooks.beforeOuterCommit = undefined;
      let database: Record<string, string> = { DB_DRIVER: 'sqlite', DB_DATABASE: ':memory:' };

      if (driver !== 'sqlite') {
        // A database of its own per run (the prefix the test run's cleanup drops), in the collation `migratedConnections` uses.
        const name = `marmeon_test_${process.env.MARMEON_TEST_DATABASE_TAG ?? 'untagged'}_oauth_forget_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
        const base = driver === 'pgsql' ? PGSQL_URL! : MYSQL_URL!;
        const admin = new Connections({
          connections: { default: { driver, url: base, poolMax: 1 } },
          root: '/',
          logger: new ConsoleLogger(),
        });

        await (
          driver === 'pgsql'
            ? sql`create database ${sql.id(name)}`
            : sql`create database ${sql.id(name)} default character set utf8mb4 collate utf8mb4_0900_ai_ci`
        ).execute(admin.get());
        const url = new URL(base);

        url.pathname = `/${name}`;
        database = { DB_DRIVER: driver, DB_URL: url.href };
        dropDatabase = async () => {
          await (
            driver === 'pgsql' ? sql`drop database ${sql.id(name)} with (force)` : sql`drop database ${sql.id(name)}`
          ).execute(admin.get());
          await admin.destroy();
        };
      }

      const hub = () =>
        definition({
          label: 'Hub',
          endpoints: { authorizeUrl: 'https://gh.example.com/authorize', tokenUrl: 'https://gh.example.com/token' },
          profile: async () => ({ id: 'gh-1' }),
          mapUser: (raw) => ({
            id: (raw as { id: string }).id,
            email: null,
            emailVerified: false,
            name: null,
            nickname: 'hub',
            avatar: null,
          }),
        });

      app = await createApplication(
        {
          root: workspaceTempDir('marmeon-oauth-forget-'),
          discover: false,
          providers: [
            EncryptionServiceProvider,
            HttpServiceProvider,
            ServerServiceProvider,
            SessionServiceProvider,
            DatabaseServiceProvider,
            CacheServiceProvider,
            AuthServiceProvider,
            FetchServiceProvider,
            OAuthServiceProvider,
            providerBringing('Providers', { gh: hub }),
            SocialAccountsServiceProvider,
            TestAppProvider,
          ],
          modules: [defineModule({ name: 'auth-forget-test', routes, migrations: AUTH_TABLES })],
        },
        {
          env: {
            NODE_ENV: 'test',
            APP_KEY: generateKey(),
            APP_URL: 'https://app.example.com',
            OAUTH_GH_CLIENT_ID: 'client',
            OAUTH_GH_CLIENT_SECRET: 'secret',
            SESSION_DRIVER: 'memory',
            SESSION_LOTTERY: '0/1',
            LOG_LEVEL: 'silent',
            ...database,
            HASH_ARGON_MEMORY_KB: '1024',
            HASH_ARGON_TIME: '1',
            CACHE_DRIVER: 'memory',
          },
          override: (container: Container) => {
            container.make(CsrfProtection).disable();
            container.instance(Logger, {
              debug: () => {},
              info: () => {},
              warn: () => {},
              error: (message: string) => void hooks.errors.push(message),
              child() {
                return this;
              },
            } as unknown as Logger);
          },
        },
      );
      await app.container.make(Migrator).migrate();
      await new Migrator(
        { modules: [{ name: 'oauth', migrations: WITHOUT_FOREIGN_KEY }], root: '/' } as unknown as Application,
        connections(),
      ).migrate();
      store = app.container.make(SocialAccountStore);
      kernel = createHttpKernel(app);
    });
    afterEach(async () => {
      await app[Symbol.asyncDispose]();
      await dropDatabase();
      dropDatabase = async () => {};
    });

    it('does not sign a new account with the same id in through the provider account of the deleted one', async () => {
      await add(7);
      await add(8);
      expect(await signInWithProvider(), 'before the delete the identity signs its owner in').toEqual({
        outcome: 'signed-in',
        signedInAs: 7,
      });
      await remove(7);
      // The table has no foreign key: the row of the deleted account is still there.
      expect(await linked(7)).toBe(1);
      expect((await accounts().forget({ id: 7, email: 'user7@example.com' })).ok).toBe(true);
      expect(await linked(7)).toBe(0);
      expect(await linked(8), "another account's link stays").toBe(1);

      // A new account takes the id over.
      users.accounts.set(7, { id: 7, email: 'new7@example.com', key: null });
      await sql`insert into users (id) values (7)`.execute(connections().get());
      expect(await signInWithProvider()).toEqual({ outcome: 'email-required', signedInAs: null });
      expect(await store.find('github', 'gh-7')).toBeUndefined();
    });

    it('does not sign the new account in through an old link when forget() runs in the transaction that creates it', async () => {
      const create = async () => {
        users.accounts.set(7, { id: 7, email: 'new7@example.com', key: null });
        await sql`insert into users (id) values (7)`.execute(connections().get());
      };

      await add(7);
      await remove(7);
      await create();
      expect(await signInWithProvider(), 'without forget() the old link opens the new account').toEqual({
        outcome: 'signed-in',
        signedInAs: 7,
      });
      await remove(7);

      await connections().transaction(async () => {
        expect((await accounts().forget({ id: 7, email: null })).ok).toBe(true);
        await create();
      });

      expect(await signInWithProvider()).toEqual({ outcome: 'email-required', signedInAs: null });
      expect(await linked(7)).toBe(0);
    });

    it('keeps the links of an account that is still there, and answers exists', async () => {
      await add(7);
      const outcome = await accounts().forget({ id: 7, email: null });

      expect(outcome.ok).toBe(false);
      expect(await linked(7)).toBe(1);
    });

    it('takes the links out with the transaction of the delete: a rollback brings them back, a commit keeps them gone', async () => {
      await add(7);
      await add(8);
      const marker = new Error('delete failed');

      await remove(7);
      await expect(
        connections().transaction(async () => {
          expect((await accounts().forget({ id: 7, email: null })).ok).toBe(true);
          expect(await linked(7), 'inside the transaction').toBe(0);
          throw marker;
        }),
      ).rejects.toBe(marker);
      expect(await linked(7), 'after the rollback').toBe(1);

      await connections().transaction(async () => {
        expect((await accounts().forget({ id: 7, email: null })).ok).toBe(true);
      });
      expect(await linked(7), 'after the commit').toBe(0);
      expect(await linked(8)).toBe(1);
    });

    describe('a sign-in that links an existing account by its address', () => {
      /** Account 7 with no link yet, in the app's users and in `users`. */
      const addUnlinked = async () => {
        users.accounts.set(7, { id: 7, email: 'user7@example.com', key: null });
        await sql`insert into users (id) values (7)`.execute(connections().get());
      };
      /** The events the app dispatched, whichever dispatcher instance sent them. */
      let events: object[];
      const dispatched = (Event: abstract new (...args: never[]) => object) => events.filter((event) => event instanceof Event);

      beforeEach(() => {
        events = [];
        const original = EventDispatcher.prototype.dispatch;

        vi.spyOn(EventDispatcher.prototype, 'dispatch').mockImplementation(function (this: EventDispatcher, event: object) {
          events.push(event);

          return original.call(this, event as never);
        } as never);
        vi.mocked(removeLinkById).mockClear();
      });
      afterEach(() => vi.restoreAllMocks());

      it('takes the link out again and signs nobody in when the account is deleted between the insert and the commit', async () => {
        await addUnlinked();
        hooks.afterLinkCommit = () => remove(7);

        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
        expect(hooks.fired, 'the account was deleted after the commit').toBe(true);
        expect(hooks.lookups).toBeGreaterThanOrEqual(3);
        expect(await linked(7)).toBe(0);
        expect(dispatched(SocialAccountLinked)).toEqual([]);
      });

      it('takes the link out again and signs nobody in when a new account with another address took the id over', async () => {
        await addUnlinked();
        hooks.afterLinkCommit = async () => {
          users.accounts.set(7, { id: 7, email: 'new7@example.com', key: null });
        };

        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
        expect(hooks.fired, 'the id was taken over after the commit').toBe(true);
        expect(await linked(7)).toBe(0);
        expect(dispatched(SocialAccountLinked)).toEqual([]);
      });

      it('keeps the link and signs the account in when the lookup of the app still finds it, whatever the case of the address', async () => {
        await addUnlinked();
        hooks.afterLinkCommit = async () => {
          users.accounts.get(7)!.email = ' User7@Example.com ';
        };

        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'signed-in', signedInAs: 7 });
        expect(hooks.fired).toBe(true);
        expect(await linked(7)).toBe(1);
        expect(dispatched(SocialAccountLinked)).toHaveLength(1);
      });

      it('refuses and takes the link out when another account has the address after the commit', async () => {
        await addUnlinked();
        hooks.afterLinkCommit = async () => {
          users.accounts.set(7, { id: 7, email: 'new7@example.com', key: null });
          users.accounts.set(9, { id: 9, email: 'user7@example.com', key: null });
        };

        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
        expect(hooks.fired).toBe(true);
        expect(await linked(7)).toBe(0);
        expect(dispatched(SocialAccountLinked)).toEqual([]);
      });

      it('refuses and takes the link out when the address is no longer verified after the commit', async () => {
        await addUnlinked();
        hooks.afterLinkCommit = async () => {
          hooks.unverified = true;
        };

        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
        expect(hooks.fired).toBe(true);
        expect(await linked(7)).toBe(0);
        expect(dispatched(SocialAccountLinked)).toEqual([]);
      });

      it('refuses and takes the link out when the lookup after the commit throws', async () => {
        await addUnlinked();
        hooks.throwAt = 3;

        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
        expect(hooks.lookups, 'the lookup after the commit ran').toBe(3);
        expect(await linked(7)).toBe(0);
        expect(dispatched(SocialAccountLinked)).toEqual([]);
      });

      // Postgres only: on MySQL `forget()` waits for the lock of an uncommitted link, so a link written here would hang the test.
      it.runIf(driver === 'pgsql')(
        'leaves no link of an account that is deleted and forgotten before the commit of the app transaction around signIn()',
        async () => {
          await addUnlinked();
          let signedIn!: () => void;
          let release!: () => void;
          const answered = new Promise<void>((resolve) => (signedIn = resolve));
          const held = new Promise<void>((resolve) => (release = resolve));

          hooks.beforeOuterCommit = async () => {
            signedIn();
            await held;
          };

          const request = signInWithProvider('/sign-in-by-address-in-transaction');
          let first: Awaited<typeof request>;

          try {
            await answered;
            // In the call chain of the test, so that it does not join the transaction of the request.
            await connections().transaction(async () => {
              await remove(7);
              expect((await accounts().forget({ id: 7, email: 'user7@example.com' })).ok).toBe(true);
            });
          } finally {
            release();
            first = await request;
          }

          expect(await linked(7)).toBe(0);
          // A new account takes the id over.
          users.accounts.set(7, { id: 7, email: 'new7@example.com', key: null });
          await sql`insert into users (id) values (7)`.execute(connections().get());
          expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
          expect(first.outcome).toMatch(/SocialAccounts\.signIn\(\) must run outside a database transaction/);
        },
      );

      it('still refuses, and logs, when the link cannot be taken out again', async () => {
        await addUnlinked();
        hooks.afterLinkCommit = () => remove(7);
        vi.mocked(removeLinkById).mockRejectedValueOnce(new Error('database gone'));

        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
        expect(vi.mocked(removeLinkById)).toHaveBeenCalledTimes(1);
        expect(hooks.errors).toEqual([expect.stringMatching(/taking the link out again failed/)]);
        expect(dispatched(SocialAccountLinked)).toEqual([]);
      });
    });

    it('writes no unlinking event for the links it takes', async () => {
      await add(7);
      await remove(7);
      const events: object[] = [];
      const original = EventDispatcher.prototype.dispatch;

      vi.spyOn(EventDispatcher.prototype, 'dispatch').mockImplementation(function (this: EventDispatcher, event: object) {
        events.push(event);

        return original.call(this, event as never);
      } as never);
      try {
        expect((await accounts().forget({ id: 7, email: null })).ok).toBe(true);
        expect(await linked(7)).toBe(0);
        expect(events.filter((event) => event instanceof SocialAccountUnlinked)).toEqual([]);
      } finally {
        vi.restoreAllMocks();
      }
    });

    // Two transactions at once need a server: SQLite has one connection, MySQL's repeatable read is its own matter.
    it.runIf(driver === 'pgsql')(
      'takes a link written while forget() is still open: the second run after its commit, then a new account with the id is not signed in',
      async () => {
        const old = { id: 7, email: 'user7@example.com', key: null };

        users.accounts.set(7, old);
        await sql`insert into users (id) values (7)`.execute(connections().get());
        let forgotten!: () => void;
        let release!: () => void;
        const forgetReturned = new Promise<void>((resolve) => (forgotten = resolve));
        const held = new Promise<void>((resolve) => (release = resolve));
        // The app deletes the account and calls forget(); its transaction stays open. Readers of other transactions still see the row.
        const deleting = connections().transaction(async () => {
          await remove(7);
          expect((await accounts().forget({ id: 7, email: old.email })).ok).toBe(true);
          hooks.snapshot = old;
          forgotten();
          await held;
        });

        await forgetReturned;
        // The sign-in links the account by its address now: its insert is not seen by the removal that already ran, its lookups still see account 7.
        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'signed-in', signedInAs: 7 });
        expect(hooks.lookups).toBeGreaterThanOrEqual(3);
        expect(await linked(7), 'the link is there while the delete is open').toBe(1);
        release();
        await deleting;
        expect(await linked(7), 'taken after the commit of the delete').toBe(0);

        hooks.snapshot = undefined;
        users.accounts.set(7, { id: 7, email: 'new7@example.com', key: null });
        await sql`insert into users (id) values (7)`.execute(connections().get());
        expect(await signInWithProvider('/sign-in-by-address')).toEqual({ outcome: 'account-exists', signedInAs: null });
      },
    );
  },
);
