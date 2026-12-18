import { CacheServiceProvider } from '@marmeon/cache';
import { createApplication, defineModule, err, Logger, ok, type Container } from '@marmeon/core';
import { DatabaseServiceProvider, Migrator, Connections, type Migration } from '@marmeon/database';
import { runMigration } from '@marmeon/database/internal';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { accountScope } from '@marmeon/session/internal';
import { CsrfProtection, SessionEndings, SessionServiceProvider, UserSessions } from '@marmeon/session';
import { describe, expect, it, vi } from 'vitest';
import {
  AccountSessions,
  Auth,
  authenticate,
  AccessTokenStore,
  AuthServiceProvider,
  DatabaseEmailChanges,
  EmailChangeStore,
  PasswordResetTokenStore,
  TwoFactorState,
  UserProvider,
  type AuthUser,
  type Credentials,
} from './index.ts';
import { onAccountForgotten } from './forget-hooks.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { MemoryUsers } from './test-helpers/users.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

const SESSIONS_MIGRATION = new URL('../../session/stubs/migrations/0001_01_01_000000_create_sessions_table.ts', import.meta.url);

/** Accounts in memory, with a session key; `KeylessUsers` cannot store one. */
class Users extends MemoryUsers<AuthUser> {}

class KeylessUsers extends Users {
  // @ts-expect-error — a provider that cannot store a key has no such method
  override updateSessionKey = undefined;
}

class SignInController extends Controller {
  readonly #auth: Auth;
  readonly #users: UserProvider;
  constructor(auth: Auth, users: UserProvider) {
    super();
    this.#auth = auth;
    this.#users = users;
  }

  async handle(ctx: { params: { id: string } }) {
    const found = await this.#users.findById(Number(ctx.params.id) as never);

    await this.#auth.signIn(found!.user, { remember: true });

    return { ok: true };
  }
}

class EndOtherSessionsController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { done: await this.#auth.updateSessionKey() };
  }
}

class WhoController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle() {
    return { id: (await this.#auth.user())?.id ?? null };
  }
}

const routes = openRoutes((Route) => {
  Route.post('/as/:id', SignInController);
  Route.get('/login', () => 'login').name('auth.login');
  Route.get('/who', WhoController);
  Route.middleware(authenticate()).post('/end-other-sessions', EndOtherSessionsController);
  Route.middleware(authenticate()).get('/me', (ctx) => ({ id: ctx.user.id }));
});

const ada: AuthUser = { id: 1, name: 'Ada', email: 'ada@example.com' };

async function boot(
  users: UserProvider,
  driver: 'memory' | 'database' = 'memory',
  withEmailChanges = false,
  claim?: (container: Container) => void,
  logger?: Logger,
) {
  const application = await createApplication(
    {
      root: workspaceTempDir('marmeon-account-sessions-'),
      discover: false,
      providers: [
        EncryptionServiceProvider,
        HttpServiceProvider,
        ServerServiceProvider,
        SessionServiceProvider,
        DatabaseServiceProvider,
        CacheServiceProvider,
        AuthServiceProvider,
      ],
      modules: [
        defineModule({
          name: 'account-sessions-test',
          routes,
          migrations: new URL('./__fixtures__/migrations/', import.meta.url),
        }),
      ],
    },
    {
      env: {
        NODE_ENV: 'test',
        APP_KEY: generateKey(),
        SESSION_DRIVER: driver,
        SESSION_LOTTERY: '0/1',
        LOG_LEVEL: 'silent',
        CACHE_DRIVER: 'memory',
        DB_DATABASE: ':memory:',
        HASH_ARGON_MEMORY_KB: '1024',
        HASH_ARGON_TIME: '1',
      },
      override: (container: Container) => {
        container.make(CsrfProtection).disable();
        container.instance(UserProvider, users);
        if (withEmailChanges) container.singleton(EmailChangeStore, DatabaseEmailChanges);
        claim?.(container);
        if (logger) container.instance(Logger, logger);
      },
    },
  );

  await application.container.make(Migrator).migrate();
  if (driver === 'database') {
    const connections = application.container.make(Connections);
    const migration = ((await import(SESSIONS_MIGRATION.href)) as { default: Migration }).default;

    await runMigration(connections, migration);
  }

  const kernel = createHttpKernel(application);
  const browser = (jar: Map<string, string> = new Map()) => {
    const send = async (path: string, init: { method?: string } = {}) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await kernel.request(path, {
        method: init.method ?? 'GET',
        headers: { cookie, accept: 'application/json' },
      });

      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (value === '' || attributes.some((attribute) => /max-age=0\b/i.test(attribute.trim()))) jar.delete(name);
        else jar.set(name, value);
      }

      return response;
    };

    return { send, jar };
  };

  return {
    browser,
    accounts: application.container.make(AccountSessions),
    connections: application.container.make(Connections),
    resets: application.container.make(PasswordResetTokenStore),
    access: application.container.make(AccessTokenStore),
    application,
  };
}

const rememberWho = async (browser: Awaited<ReturnType<typeof boot>>['browser'], cookie: string) =>
  (await (await browser(new Map([['marmeon_remember', cookie]])).send('/who')).json()) as { id: number | null };

describe('AccountSessions.end()', () => {
  it('ends every session of the account and its remember-me cookies, and spares other accounts', async () => {
    const users = new Users();

    users.add(ada);
    users.add({ id: 2, name: 'Bob', email: 'bob@example.com' });
    const { browser, accounts } = await boot(users);
    const laptop = browser();
    const phone = browser();
    const bob = browser();

    await laptop.send('/as/1', { method: 'POST' });
    await phone.send('/as/1', { method: 'POST' });
    await bob.send('/as/2', { method: 'POST' });
    const cookie = laptop.jar.get('marmeon_remember')!;
    const other = phone.jar.get('marmeon_remember')!;

    expect(cookie).toBeDefined();
    expect((await laptop.send('/me')).status, 'before').toBe(200);

    expect(await accounts.end(1)).toEqual(ok({ removed: 0, accessTokens: 0 }));
    expect((await laptop.send('/me')).status).toBe(401);
    expect((await phone.send('/me')).status).toBe(401);
    expect(await rememberWho(browser, cookie)).toEqual({ id: null });
    expect(await rememberWho(browser, other)).toEqual({ id: null });
    expect((await bob.send('/me')).status).toBe(200);
  });

  it('deletes the rows at once with the database driver', async () => {
    const users = new Users();

    users.add(ada);
    const { browser, accounts } = await boot(users, 'database');

    await browser().send('/as/1', { method: 'POST' });
    await browser().send('/as/1', { method: 'POST' });
    expect(await accounts.end(1)).toEqual(ok({ removed: 2, accessTokens: 0 }));
  });

  it('answers missing for an id that is no account, and writes nothing', async () => {
    const users = new Users();

    users.add(ada);
    const { browser, accounts } = await boot(users);
    const laptop = browser();

    await laptop.send('/as/1', { method: 'POST' });
    const cookie = laptop.jar.get('marmeon_remember')!;
    const key = users.rows.get(1)!.key; // written by the sign-in

    for (const id of [Number.NaN, '', Number.MAX_SAFE_INTEGER + 2, 1.5, 99]) {
      expect(await accounts.end(id as never), String(id)).toEqual(err({ kind: 'missing' }));
    }

    expect(users.rows.get(1)!.key, 'no key written').toBe(key);
    expect((await laptop.send('/me')).status).toBe(200);
    expect(await rememberWho(browser, cookie), 'the tokens stay').toEqual({ id: 1 });
  });

  it('throws inside a database transaction, before it writes anything', async () => {
    const users = new Users();

    users.add(ada);
    const { browser, accounts, connections } = await boot(users);
    const laptop = browser();

    await laptop.send('/as/1', { method: 'POST' });
    const cookie = laptop.jar.get('marmeon_remember')!;
    const key = users.rows.get(1)!.key; // written by the sign-in

    await expect(connections.transaction(() => accounts.end(1))).rejects.toThrow(/outside a database transaction/);
    expect(users.rows.get(1)!.key).toBe(key);
    expect(await rememberWho(browser, cookie), 'the tokens stay').toEqual({ id: 1 });
  });

  it('is not starved by a request that replaces the key at the same moment: that request is signed out, end() succeeds', async () => {
    const users = new Users();

    users.add(ada);
    const { browser, accounts } = await boot(users);
    const attacker = browser();

    await attacker.send('/as/1', { method: 'POST' });
    // The attacker's own key rotation lands while end() has just read the account — before end() writes.
    users.after = async () => {
      expect((await attacker.send('/end-other-sessions', { method: 'POST' })).status).toBe(200);
    };

    expect(await accounts.end(1)).toEqual(ok({ removed: 0, accessTokens: 0 }));
    expect((await attacker.send('/me')).status).toBe(401);
    expect(await rememberWho(browser, attacker.jar.get('marmeon_remember') ?? 'none')).toEqual({ id: null });
  });

  it('throws before it writes anything when the provider cannot store a session key', async () => {
    const users = new KeylessUsers();

    // The account has a key: a provider that cannot store one cannot sign in an account without one.
    users.add(ada, null, 'k'.repeat(43));
    const { browser, accounts } = await boot(users as never, 'database');
    const laptop = browser();

    await laptop.send('/as/1', { method: 'POST' });
    const cookie = laptop.jar.get('marmeon_remember')!;

    await expect(accounts.end(1)).rejects.toThrow(/\[marmeon:A5\].*updateSessionKey\(id, key, expected\).*session_key/s);
    expect((await laptop.send('/me')).status, 'the session stays').toBe(200);
    expect(await rememberWho(browser, cookie), 'the tokens stay').toEqual({ id: 1 });
  });

  it('deletes the remember-me tokens before it touches the key: when the key cannot be replaced, no cookie signs in', async () => {
    class ForgetfulUsers extends Users {
      override async findById(id: number): Promise<Credentials | undefined> {
        const found = await super.findById(id);

        return found && { ...found, sessionKey: null };
      }
    }
    const users = new ForgetfulUsers();

    users.add(ada);
    const { browser, accounts } = await boot(users);
    const laptop = browser();

    await laptop.send('/as/1', { method: 'POST' });
    const cookie = laptop.jar.get('marmeon_remember')!;

    await expect(accounts.end(1)).rejects.toThrow(/does not hand it back as sessionKey/);
    expect(await rememberWho(browser, cookie)).toEqual({ id: null });
  });

  it('a remember-me sign-in that is running when the account is ended stays a guest', async () => {
    const users = new Users();

    users.add(ada);
    const { browser, accounts } = await boot(users);
    const laptop = browser();

    await laptop.send('/as/1', { method: 'POST' });
    const cookie = laptop.jar.get('marmeon_remember')!;

    // The sign-in has read the account (the old key) when another request ends everything.
    users.after = () => accounts.end(1);
    const reopened = browser(new Map([['marmeon_remember', cookie]]));

    expect(await (await reopened.send('/who')).json()).toEqual({ id: null });
    expect((await reopened.send('/me')).status).toBe(401);
    expect(reopened.jar.has('marmeon_remember')).toBe(false);
  });
});

describe('AccountSessions.forget()', () => {
  type Booted = Awaited<ReturnType<typeof boot>>;
  const rows = async (booted: Booted, table: string, column: string) =>
    (await booted.connections.get<any>().selectFrom(table).select(column).execute()).map((row: any) => row[column]) as unknown[];
  const links = (booted: Booted) => rows(booted, 'password_reset_tokens', 'email');
  const signInOwners = async (booted: Booted) => (await rows(booted, 'sign_ins', 'user_id')).map(String).sort();
  const sessionOwners = async (booted: Booted) => (await rows(booted, 'sessions', 'user_id')).map(String).sort();
  const tokenOwners = async (booted: Booted) => (await rows(booted, 'personal_access_tokens', 'user_id')).map(String).sort();
  const changeOwners = async (booted: Booted) => (await rows(booted, 'email_changes', 'user_id')).map(String).sort();
  // The address as the app stored it: the links are deleted under it and under its trimmed lower-case form.
  const STORED = ' Ada@Example.com ';
  const bob = { id: 2, name: 'Bob', email: 'bob@example.com' };

  async function setup(driver: 'memory' | 'database' = 'memory') {
    const users = new Users();

    users.add(ada);
    users.add(bob);
    const booted = await boot(users, driver, true);
    const laptop = booted.browser();
    const other = booted.browser();

    await laptop.send('/as/1', { method: 'POST' });
    await other.send('/as/2', { method: 'POST' });
    // Stored as the app wrote it, untrimmed and in mixed case, and as the normal form: both are Ada's links.
    await booted.resets.create(' Ada@Example.com ', 0);
    await booted.resets.create('bob@example.com', 0);
    const db = booted.connections.get<any>();

    await db
      .insertInto('password_reset_tokens')
      .values({ email: 'ada@example.com', token_hash: 'x'.repeat(64), created_at: new Date() })
      .execute();
    for (const id of [1, 2]) {
      await booted.access.create(id, 'ci', { abilities: ['*'], expiresIn: null });
      await db
        .insertInto('email_changes')
        .values({
          user_id: id,
          email: `new${id}@example.com`,
          token_hash: 'y'.repeat(64),
          expires_at: new Date(Date.now() + 3_600_000),
          created_at: new Date(),
        })
        .execute();
    }

    const heard: string[] = [];

    booted.application.container.make(SessionEndings).listenAccounts((scope) => void heard.push(scope));

    return { users, ...booted, laptop, other, heard, cookie: laptop.jar.get('marmeon_remember')! };
  }

  it('ends the sign-ins, API tokens, both reset links and the pending change of a deleted account, and spares another account', async () => {
    const booted = await setup();
    const { users, accounts, browser, other } = booted;

    expect(await links(booted)).toHaveLength(3);
    expect(await tokenOwners(booted)).toEqual(['1', '2']);
    expect(await changeOwners(booted)).toEqual(['1', '2']);
    users.rows.delete(1);

    expect(await accounts.forget({ id: 1, email: STORED })).toEqual(ok());
    expect(await links(booted)).toEqual(['bob@example.com']);
    expect(await signInOwners(booted)).toEqual(['2']);
    expect(await tokenOwners(booted), 'API tokens').toEqual(['2']);
    expect(await changeOwners(booted), 'changes of address').toEqual(['2']);
    expect((await other.send('/me')).status, "Bob's session").toBe(200);
    expect(await rememberWho(browser, other.jar.get('marmeon_remember')!), "Bob's cookie").toEqual({ id: 2 });
  });

  it('is idempotent: a second call answers ok and changes nothing more', async () => {
    const booted = await setup();

    booted.users.rows.delete(1);
    expect(await booted.accounts.forget({ id: 1, email: STORED })).toEqual(ok());
    expect(await signInOwners(booted), 'after the first call').toEqual(['2']);
    expect(await booted.accounts.forget({ id: 1, email: STORED })).toEqual(ok());
    expect(await signInOwners(booted)).toEqual(['2']);
    expect(await links(booted)).toEqual(['bob@example.com']);
    expect(await tokenOwners(booted)).toEqual(['2']);
  });

  it('removes only the stored sessions of the id with the database driver, outside a transaction', async () => {
    const booted = await setup('database');

    expect(await sessionOwners(booted)).toEqual(['1', '2']);
    booted.users.rows.delete(1);
    expect(await booted.accounts.forget({ id: 1, email: null })).toEqual(ok());
    expect(await sessionOwners(booted), "Ada's session is gone, Bob's stays").toEqual(['2']);
    expect(await links(booted), 'no address given: the links stay').toHaveLength(3);
  });

  it('answers exists for an account that is still there, and writes nothing', async () => {
    const booted = await setup('database');
    const { accounts, browser, laptop, cookie, heard } = booted;
    const before = await sessionOwners(booted);

    expect(await accounts.forget({ id: 1, email: STORED })).toEqual(err({ kind: 'exists' }));
    expect(await sessionOwners(booted), 'no stored session is deleted').toEqual(before);
    expect((await laptop.send('/me')).status, 'the session stays').toBe(200);
    expect(await rememberWho(browser, cookie), 'the remember-me cookie stays').toEqual({ id: 1 });
    expect(await links(booted)).toHaveLength(3);
    expect(await tokenOwners(booted)).toEqual(['1', '2']);
    expect(await changeOwners(booted)).toEqual(['1', '2']);
    expect(heard).toEqual([]);
  });

  it('rolls back with the transaction: sign-ins, links, tokens and changes come back, and the stored sessions are untouched', async () => {
    const booted = await setup('database');
    const { users, accounts, connections, browser, cookie, heard } = booted;
    const marker = new Error('delete failed');

    const key = users.rows.get(1)!.key;

    users.rows.delete(1);
    await expect(
      connections.transaction(async () => {
        expect(await accounts.forget({ id: 1, email: STORED })).toEqual(ok());
        expect(await links(booted), 'inside').toEqual(['bob@example.com']);
        throw marker;
      }),
    ).rejects.toBe(marker);

    expect(await links(booted)).toHaveLength(3);
    expect(await signInOwners(booted)).toEqual(['1', '2']);
    expect(await tokenOwners(booted)).toEqual(['1', '2']);
    expect(await changeOwners(booted)).toEqual(['1', '2']);
    expect(await sessionOwners(booted)).toEqual(['1', '2']);
    expect(heard).toEqual([]);
    users.add(ada, null, key); // the app's own rollback brings the row back as it was
    expect(await rememberWho(browser, cookie), 'the cookie signs in again').toEqual({ id: 1 });
  });

  it('commits with the transaction: everything of the id is gone, the stored sessions after the commit, Bob keeps his', async () => {
    const booted = await setup('database');
    const { users, accounts, connections, heard } = booted;

    users.rows.delete(1);
    await connections.transaction(async () => {
      expect(await accounts.forget({ id: 1, email: STORED })).toEqual(ok());
      expect(await sessionOwners(booted), 'sessions follow the commit').toEqual(['1', '2']);
      expect(heard, 'streams follow the commit').toEqual([]);
    });

    expect(await links(booted)).toEqual(['bob@example.com']);
    expect(await signInOwners(booted)).toEqual(['2']);
    expect(await sessionOwners(booted)).toEqual(['2']);
    expect(heard, "the account scope, never Bob's").toContain(accountScope(1));
    expect(heard).not.toContain(accountScope(2));
  });

  describe('the hooks of other packages', () => {
    /** Boots like `setup()`, with `hooks` claimed on the app's container; Ada (1) has a sign-in, Bob (2) too. */
    async function withHooks(hooks: Record<string, (input: { readonly userId: unknown }) => Promise<void>>, logger?: Logger) {
      const users = new Users();

      users.add(ada);
      users.add(bob);
      const booted = await boot(
        users,
        'memory',
        true,
        (container) => {
          for (const [name, hook] of Object.entries(hooks)) onAccountForgotten(container, name, hook as never);
        },
        logger,
      );

      await booted.browser().send('/as/1', { method: 'POST' });
      await booted.browser().send('/as/2', { method: 'POST' });

      return { users, ...booted };
    }

    it("runs each hook once with the id, after the guard's own deletes and inside the transaction, in the order claimed", async () => {
      const seen: unknown[] = [];
      const booted = await withHooks({
        first: async ({ userId }) => {
          seen.push({
            first: userId,
            inTransaction: booted_().connections.inTransaction(),
            signIns: await signInOwners(booted_()),
          });
        },
        second: async ({ userId }) => void seen.push({ second: userId }),
      });
      const booted_ = () => booted;

      booted.users.rows.delete(1);
      await booted.connections.transaction(async () => {
        expect(await booted.accounts.forget({ id: 1, email: null })).toEqual(ok());
      });
      // The first two entries are the run in the transaction; the rest is the second run after the commit.
      expect(seen.slice(0, 2)).toEqual([{ first: 1, inTransaction: true, signIns: ['2'] }, { second: 1 }]);
    });

    it('runs each hook a second time after the commit of the transaction, and only once outside one', async () => {
      const seen: boolean[] = [];
      const booted = await withHooks({ one: async () => void seen.push(booted_().connections.inTransaction()) });
      const booted_ = () => booted;

      booted.users.rows.delete(1);
      await booted.connections.transaction(async () => {
        await booted.accounts.forget({ id: 1, email: null });
        expect(seen, 'before the commit').toEqual([true]);
      });
      expect(seen, 'in the transaction, then after its commit').toEqual([true, false]);

      seen.length = 0;
      booted.users.rows.delete(2);
      await booted.accounts.forget({ id: 2, email: null });
      expect(seen, 'no transaction, no second run').toEqual([false]);
    });

    it('logs a failure of the run after the commit and does not throw it', async () => {
      let runs = 0;
      const errors: string[] = [];
      const logger = {
        debug() {},
        info() {},
        warn() {},
        error: (message: string) => void errors.push(message),
        child() {
          return logger;
        },
      } as unknown as Logger;
      const booted = await withHooks(
        {
          one: async () => {
            runs += 1;
            if (runs === 2) throw new Error('second run failed');
          },
        },
        logger,
      );

      booted.users.rows.delete(1);
      await booted.connections.transaction(async () => {
        expect(await booted.accounts.forget({ id: 1, email: null })).toEqual(ok());
      });
      expect(runs).toBe(2);
      expect(errors).toEqual(['What another package keeps for a deleted account could not be deleted after the commit']);
    });

    it('refuses a claim once the auth provider booted', async () => {
      const booted = await withHooks({});

      expect(() => onAccountForgotten(booted.application.container, 'late', async () => {})).toThrow(
        /A12.*after the auth provider booted/,
      );
    });

    it('runs no hook for an account that is still there', async () => {
      let ran = 0;
      const booted = await withHooks({ one: async () => void (ran += 1) });

      expect(await booted.accounts.forget({ id: 1, email: null })).toEqual(err({ kind: 'exists' }));
      expect(ran).toBe(0);
    });

    it('throws what a hook throws and, inside the transaction, leaves the sign-ins and everything the delete wrote in place', async () => {
      const marker = new Error('hook failed');
      const booted = await withHooks({
        one: async () => {
          throw marker;
        },
      });

      booted.users.rows.delete(1);
      await expect(
        booted.connections.transaction(async () => {
          await booted.accounts.forget({ id: 1, email: null });
        }),
      ).rejects.toBe(marker);
      expect(await signInOwners(booted)).toEqual(['1', '2']);
    });
  });

  it('deletes a reset link stored after forget() and before the commit', async () => {
    const booted = await setup();
    const { users, accounts, connections, resets } = booted;

    users.rows.delete(1);
    await connections.transaction(async () => {
      await accounts.forget({ id: 1, email: STORED });
      await resets.create('ada@example.com', 0);
      expect(await links(booted), 'stored inside').toContain('ada@example.com');
    });

    expect(await links(booted)).toEqual(['bob@example.com']);
  });

  it('deletes a sign-in stored after forget() and before the commit', async () => {
    const booted = await setup();
    const { users, accounts, connections } = booted;

    users.rows.delete(1);
    await connections.transaction(async () => {
      await accounts.forget({ id: 1, email: STORED });
      const now = new Date();

      await connections
        .get<any>()
        .insertInto('sign_ins')
        .values({ id: 'late-sign-in', user_id: 1, signed_in_at: now, last_seen_at: now, created_at: now, updated_at: now })
        .execute();
      expect(await signInOwners(booted), 'stored inside').toEqual(['1', '2']);
    });

    expect(await signInOwners(booted)).toEqual(['2']);
  });

  it('deletes an API token stored after forget() and before the commit', async () => {
    const booted = await setup();
    const { users, accounts, connections, access } = booted;

    users.rows.delete(1);
    await connections.transaction(async () => {
      await accounts.forget({ id: 1, email: STORED });
      await access.create(1, 'late', { abilities: ['*'], expiresIn: null });
      expect(await tokenOwners(booted), 'stored inside').toEqual(['1', '2']);
    });

    expect(await tokenOwners(booted)).toEqual(['2']);
  });

  it('deletes a pending change of address stored after forget() and before the commit', async () => {
    const booted = await setup();
    const { users, accounts, connections } = booted;

    users.rows.delete(1);
    await connections.transaction(async () => {
      await accounts.forget({ id: 1, email: STORED });
      await connections
        .get<any>()
        .insertInto('email_changes')
        .values({
          user_id: 1,
          email: 'late@example.com',
          token_hash: 'z'.repeat(64),
          expires_at: new Date(Date.now() + 3_600_000),
          created_at: new Date(),
        })
        .execute();
      expect(await changeOwners(booted), 'stored inside').toEqual(['1', '2']);
    });

    expect(await changeOwners(booted)).toEqual(['2']);
  });

  it('answers ok when the session store fails after the commit, and logs it', async () => {
    const booted = await setup('database');
    const logged = vi.spyOn(booted.application.container.make(Logger), 'error');
    const spy = vi.spyOn(UserSessions.prototype, 'end').mockImplementation(async () => {
      throw new Error('store down');
    });

    booted.users.rows.delete(1);
    try {
      await booted.connections.transaction(async () => {
        expect(await booted.accounts.forget({ id: 1, email: STORED })).toEqual(ok());
        expect(spy, 'not before the commit').not.toHaveBeenCalled();
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('stored sessions'), expect.anything());
    } finally {
      spy.mockRestore();
      logged.mockRestore();
    }
  });

  it('throws a TypeError for an argument that is no account, and writes nothing', async () => {
    const booted = await setup();

    booted.users.rows.delete(1);
    for (const argument of [null, { id: '', email: null }, { id: Number.NaN, email: null }, { id: 1 }, { id: 1, email: 5 }]) {
      await expect(booted.accounts.forget(argument as never), JSON.stringify(argument)).rejects.toThrow(
        /forget\(\) takes the deleted account's id and address/,
      );
    }

    expect(await links(booted)).toHaveLength(3);
    expect(await signInOwners(booted)).toEqual(['1', '2']);
  });

  it.each([
    ['PasswordResetTokenStore', 'forget', (c: Container) => c.make(PasswordResetTokenStore)],
    ['AccessTokenStore', 'revokeAll', (c: Container) => c.make(AccessTokenStore)],
    ['EmailChange', 'forget', (c: Container) => c.make(EmailChangeStore)],
    ['TwoFactorState', 'removeAll', (c: Container) => c.make(TwoFactorState)],
  ])('refuses a %s without %s() with code A6, before it writes anything', async (store, method, find) => {
    const booted = await setup();
    const target = find(booted.application.container) as unknown as Record<string, unknown>;
    const original = target[method];

    booted.users.rows.delete(1);
    target[method] = undefined;
    try {
      await expect(booted.accounts.forget({ id: 1, email: STORED })).rejects.toThrow(
        new RegExp(
          `^\\[marmeon:A6\\] AccountSessions\\.forget\\(\\) needs ${store === 'EmailChange' ? 'EmailChangeStore' : store}\\.${method}\\(\\)`,
        ),
      );
    } finally {
      target[method] = original;
    }

    expect(await signInOwners(booted), 'nothing was written').toEqual(['1', '2']);
    expect(await links(booted)).toHaveLength(3);
    expect(await tokenOwners(booted)).toEqual(['1', '2']);
    expect(await changeOwners(booted)).toEqual(['1', '2']);
  });
});
