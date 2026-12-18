import { CacheServiceProvider } from '@marmeon/cache';
import { ConsoleLogger, createApplication, defineModule, err, ok, type Container, type Logger } from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import { Connections, DatabaseServiceProvider, sql } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Auth, AUTH_SESSION_KEYS } from './auth.ts';
import { migratedConnections, MYSQL_URL } from './__fixtures__/databases.ts';
import {
  AuthServiceProvider,
  combineFactors,
  DatabaseEmailChanges,
  EMAIL_CHANGES_TABLE,
  EmailChange,
  EmailChangeStore,
  Hasher,
  TwoFactorState,
  TwoFactorStore,
  UserProvider,
  type Credentials,
  type PasswordHash,
} from './index.ts';
import { PASSKEYS_TABLE, PasskeyStore } from './passkeys/store.ts';
import { Passkeys } from './passkeys/passkeys.ts';
import { PasskeyServiceProvider } from './passkeys/provider.ts';
import { softAuthenticator, twoFactorCode } from './testing.ts';
import { TWO_FACTOR_TABLE } from './two-factor/store.ts';
import { TwoFactor } from './two-factor/two-factor.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

interface TestUser {
  id: number;
  name: string;
  email: string;
}

declare module './user.ts' {
  interface AuthTypes {
    user: TestUser;
  }
}

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });
const ada: TestUser = { id: 1, name: 'Ada', email: 'ada@example.com' };
const ORIGIN = 'http://localhost:3000';
const ENDED_KEY = 'the-key-written-by-the-end-of-the-sessions-0123456789';

/** Accounts whose hash is kept here and whose session key is read from and written to the `users` table, as an app's repository does it. */
class TableUsers implements UserProvider<TestUser> {
  connections!: Connections;
  hash: PasswordHash | null = null;
  #db() {
    return this.connections.get<any>();
  }

  async #credentials(): Promise<Credentials<TestUser>> {
    const row = (
      await sql<{ session_key: string | null }>`select session_key from users where id = ${ada.id}`.execute(this.#db())
    ).rows[0];

    return { user: ada, passwordHash: this.hash, sessionKey: row?.session_key ?? null };
  }

  async findById(id: number): Promise<Credentials<TestUser> | undefined> {
    return Number(id) === ada.id ? this.#credentials() : undefined;
  }

  async findForSignIn(email: string): Promise<Credentials<TestUser> | undefined> {
    return email === ada.email ? this.#credentials() : undefined;
  }

  async updatePasswordHash(): Promise<boolean> {
    return false;
  }

  async updateSessionKey(id: number, key: string, expected: string | null | undefined): Promise<boolean> {
    let update = this.#db().updateTable('users').set({ session_key: key }).where('id', '=', Number(id));

    if (expected !== undefined)
      update = expected === null ? update.where('session_key', 'is', null) : update.where('session_key', '=', expected);

    return (await update.executeTakeFirst()).numUpdatedRows > 0n;
  }

  async updateEverySessionKey(key: string): Promise<{ accounts: number; sampleId: number }> {
    await this.#db().updateTable('users').set({ session_key: key }).execute();

    return { accounts: 1, sampleId: 1 };
  }
}

/** What the app's side of the email change does in a test. */
const world = { delivered: [] as { token: string }[], applied: [] as string[], taken: new Set<string>() };
let connectionsOfTest: Connections;

/** Thrown to roll the app's transaction back after the action ran in it. */
class RolledBack {
  readonly answer: unknown;
  constructor(answer: unknown) {
    this.answer = answer;
  }
}

class LoginController extends Controller {
  readonly #auth: Auth;
  constructor(auth: Auth) {
    super();
    this.#auth = auth;
  }

  async handle(ctx: HttpContext) {
    const { email, password } = (await ctx.input()) as { email: string; password: string };
    const result = await this.#auth.attempt(email, password);

    return result.ok ? { signedIn: true } : { signedIn: false, error: result.error };
  }
}

class ActController extends Controller {
  readonly #passkeys: Passkeys;
  readonly #twoFactor: TwoFactor;
  readonly #emailChange: EmailChange;
  readonly #auth: Auth;
  readonly #session: Session;
  constructor(passkeys: Passkeys, twoFactor: TwoFactor, emailChange: EmailChange, auth: Auth, session: Session) {
    super();
    this.#passkeys = passkeys;
    this.#twoFactor = twoFactor;
    this.#emailChange = emailChange;
    this.#auth = auth;
    this.#session = session;
  }

  async handle(ctx: HttpContext) {
    const { method } = ctx.params as { method: string };
    const body = (await ctx.input()) as Record<string, any>;
    const apply = async (_id: unknown, email: string, verifiedAt: Date | null) => {
      world.applied.push(email);
      if (world.taken.has(email)) return err({ kind: 'duplicate' } as const);

      return ok({ email, verifiedAt });
    };
    // `inTransaction`: the call runs inside a transaction of the app, which `rollback` rolls back afterwards.
    const inApp = async <T>(run: () => Promise<T>): Promise<T> => {
      if (body.inTransaction !== true) return run();
      try {
        return await connectionsOfTest.transaction(async () => {
          const answer = await run();

          if (body.rollback === true) throw new RolledBack(answer);

          return answer;
        });
      } catch (error) {
        if (error instanceof RolledBack) return error.answer as T;
        throw error;
      }
    };

    try {
      return await inApp(async () => {
        switch (method) {
          case 'prove':
            this.#session.put(AUTH_SESSION_KEYS.twoFactorAt, Math.floor(Date.now() / 1000));

            return { done: true };
          case 'pk-options':
            return await this.#passkeys.registrationOptions();
          case 'pk-register': {
            const done = await this.#passkeys.register(body.response, body.name, body.password);

            return done.ok ? { ok: true } : { ok: false, ...done.error };
          }

          case 'tf-begin':
            return { secret: (await this.#twoFactor.begin()).secret };
          case 'tf-regenerate': {
            const done = await this.#twoFactor.regenerateRecoveryCodes(body.password);

            return done.ok ? { ok: true } : { ok: false, ...done.error };
          }

          case 'tf-confirm': {
            const done = await this.#twoFactor.confirm(body.code, body.password);

            return done.ok ? { ok: true } : { ok: false, ...done.error };
          }

          case 'email-request': {
            const done = await this.#emailChange.request(body.email, body.password, {
              deliver: async (change) => void world.delivered.push({ token: change.token }),
              apply,
            });

            return done.ok ? { ok: true, pending: done.value.pending } : { ok: false, ...done.error };
          }

          case 'email-confirm': {
            const done = await this.#emailChange.confirm(body.user, body.token, apply);

            return done.ok ? { ok: true } : { ok: false, ...done.error };
          }

          case 'who':
            return { id: (await this.#auth.user())?.id ?? null };
          default:
            return { unknown: method };
        }
      });
    } catch (error) {
      return { threw: (error as Error).message };
    }
  }
}

const routes = openRoutes((Route) => {
  Route.post('/login', LoginController);
  Route.post('/act/:method', ActController);
});

// The cases that need a MySQL server: they run when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).
describe.runIf(MYSQL_URL !== undefined)('the claims of the services on MySQL', () => {
  vi.setConfig({ testTimeout: 60_000 }); // a signed-in browser takes a password hash and several round trips; the server is shared
  let drop: () => Promise<void>;
  let other: Connections;
  let connections: Connections;
  let users: TableUsers;
  let kernel: ReturnType<typeof createHttpKernel>;
  let stopApplication: () => Promise<void>;
  let session: string[] = [];

  /** Runs once, right after the next outermost transaction's first read: a request of another process that ends every session of the account lands there. */
  let afterFirstRead: (() => Promise<void>) | undefined;
  const ending = async () =>
    void (await other.get<any>().updateTable('users').set({ session_key: ENDED_KEY }).where('id', '=', ada.id).execute());

  async function boot(privateRegistration: boolean, throttleSeconds = 0) {
    // The application selects MySQL itself (`DB_DRIVER=mysql`) on a migrated database: the stores of the auth provider are the ones it makes.
    const migrated = await migratedConnections('mysql');

    drop = migrated.close;
    const url = (migrated.connections.options() as { url: string }).url;

    other = new Connections({ connections: { default: { driver: 'mysql', url, poolMax: 2 } }, root: '/', logger: silent });
    users = new TableUsers();
    const application = await createApplication(
      {
        root: workspaceTempDir('marmeon-mysql-claims-'),
        discover: false,
        providers: [
          EncryptionServiceProvider,
          HttpServiceProvider,
          ServerServiceProvider,
          SessionServiceProvider,
          DatabaseServiceProvider,
          CacheServiceProvider,
          AuthServiceProvider,
          PasskeyServiceProvider,
        ],
        modules: [
          defineModule({ name: 'mysql-claims-test', routes, migrations: new URL('./__fixtures__/migrations/', import.meta.url) }),
        ],
      },
      {
        env: {
          NODE_ENV: 'test',
          APP_KEY: generateKey(),
          APP_NAME: 'Acme',
          APP_URL: ORIGIN,
          SESSION_DRIVER: 'memory',
          SESSION_LOTTERY: '0/1',
          LOG_LEVEL: 'silent',
          DB_DRIVER: 'mysql',
          DB_URL: url,
          CACHE_DRIVER: 'memory',
          HASH_ARGON_MEMORY_KB: '1024',
          HASH_ARGON_TIME: '1',
          AUTH_PRIVATE_REGISTRATION: privateRegistration ? 'true' : 'false',
          AUTH_EMAIL_CHANGE_THROTTLE_SECONDS: String(throttleSeconds),
        },
        // Only what an app binds itself: the provider binds no UserProvider, no EmailChangeStore and no TwoFactor, and `TwoFactorState` is the opt-in that
        // counts passkeys. The stores the provider makes (sign-ins, tokens, passkeys) are not replaced; `mysql-boot.test.ts` runs them on their own.
        override: (container: Container) => {
          container.make(CsrfProtection).disable();
          container.instance(UserProvider, users as UserProvider);
          container.singleton(EmailChangeStore, DatabaseEmailChanges);
          container.singleton(TwoFactorState, (c) => combineFactors(c.make(TwoFactorStore), c.make(PasskeyStore)));
          container.scoped(TwoFactor);
        },
      },
    );

    connections = application.container.make(Connections);
    connectionsOfTest = connections;
    expect(connections.options()).toMatchObject({ driver: 'mysql', url });
    users.connections = connections;
    users.hash = await application.container.make(Hasher).make('secret');
    // After the first read the transaction makes, whatever it is: the account ends. Only the outermost transaction counts.
    const original = connections.transaction.bind(connections) as (
      work: () => Promise<unknown>,
      options?: unknown,
    ) => Promise<unknown>;

    (connections as any).transaction = (work: () => Promise<unknown>, options?: unknown) =>
      original(async () => {
        const hook = afterFirstRead;

        afterFirstRead = undefined;
        if (hook !== undefined) {
          await connections.get<any>().selectFrom('users').select('id').execute(); // the snapshot of a transaction at REPEATABLE READ
          await hook();
        }

        return work();
      }, options);
    kernel = createHttpKernel(application);
    stopApplication = async () => {
      await application.shutdown();
      await other.destroy();
      await drop();
    };

    await connections.get<any>().insertInto('users').values({ id: ada.id, session_key: null }).execute();
    // What was written in a transaction stays in the trace if that transaction commits, however soon after it the factor is taken out again.
    const db = connections.get<any>();

    await sql`create table claim_trace (what varchar(32) not null)`.execute(db);
    await sql`create trigger trace_two_factor after update on ${sql.id(TWO_FACTOR_TABLE)} for each row insert into claim_trace values ('two-factor')`.execute(
      db,
    );
    await sql`create trigger trace_passkey after insert on ${sql.id(PASSKEYS_TABLE)} for each row insert into claim_trace values ('passkey')`.execute(
      db,
    );
  }

  async function send(path: string, json: unknown = {}): Promise<any> {
    const response = await kernel.request(path, {
      method: 'POST',
      headers: { cookie: session.join('; '), accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(json),
    });

    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const name = pair!.split('=')[0]!;

      session = [...session.filter((cookie) => !cookie.startsWith(`${name}=`)), pair!];
    }

    return response.json();
  }

  const act = (method: string, json: unknown = {}) => send(`/act/${method}`, json);

  /** Signed in as an account that has a passkey already (so a further factor is not its first and the account keeps no session key), with a second factor proven lately. */
  async function signedIn() {
    session = [];
    await connections.get<any>().deleteFrom(PASSKEYS_TABLE).execute();
    expect(await send('/login', { email: ada.email, password: 'secret' })).toEqual({ signedIn: true });
    const seeded = await new PasskeyStore(connections, new TestClock()).create({
      userId: 1,
      userHandle: 'seed-handle',
      credentialId: 'seed-credential',
      publicKey: 'seed-key',
      algorithm: -7,
      signCount: 0,
      transports: [],
      aaguid: '00000000-0000-0000-0000-000000000000',
      backupEligible: false,
      backedUp: false,
      name: 'Seed',
    });

    expect(seeded.ok).toBe(true);
    await act('prove');
    await sql`delete from claim_trace`.execute(connections.get<any>());
  }

  const keyOfAccount = async () =>
    (
      await sql<{ session_key: string | null }>`select session_key from users where id = ${ada.id}`.execute(
        connections.get<any>(),
      )
    ).rows[0]!.session_key;
  const rows = (table: string) => connections.get<any>().selectFrom(table).selectAll().execute() as Promise<unknown[]>;

  describe('with a registry that does not ask for the address first', () => {
    beforeAll(() => boot(false), 120_000);
    afterAll(() => stopApplication(), 60_000);
    beforeEach(async () => {
      world.delivered = [];
      world.applied = [];
      afterFirstRead = undefined;
      await connections.get<any>().updateTable('users').set({ session_key: null }).execute();
      await connections.get<any>().deleteFrom(TWO_FACTOR_TABLE).execute();
      await signedIn();
    });
    afterEach(() => {
      afterFirstRead = undefined;
    });

    it('EmailChange.request() writes nothing for an account that ended after the transaction took its snapshot', async () => {
      afterFirstRead = ending;
      const answer = await act('email-request', { email: 'new@example.com', password: 'secret' });

      expect(answer.threw).toMatch(/needs a signed-in user/);
      expect(world.applied, 'the address was not written').toEqual([]);
      expect((await act('who')).id).toBeNull();
    });

    // Not a snapshot case: the confirmation renews the session key first, and the compare-and-set of the claim on that key decides (with or without READ COMMITTED).
    it('TwoFactor.confirm() stores no authenticator for an account whose sessions ended after the key was renewed', async () => {
      const { secret } = await act('tf-begin');

      afterFirstRead = ending;
      const answer = await act('tf-confirm', { code: twoFactorCode(secret), password: 'secret' });

      expect(answer).toEqual({ ok: false, kind: 'signed-out' });
      // Not stored and taken out again after the commit: never stored. The claim saw the ending and rolled the transaction back.
      expect(await rows('claim_trace')).toEqual([]);
    });

    it('Passkeys.register() stores no passkey for an account that ended after the transaction took its snapshot', async () => {
      const device = softAuthenticator({ origin: ORIGIN, rpId: 'localhost', algorithm: 'ES256', synced: false });
      const options = await act('pk-options');

      afterFirstRead = ending;
      const answer = await act('pk-register', { response: device.register(options), name: 'Phone', password: 'secret' });

      expect(answer).toMatchObject({ ok: false, kind: 'signed-out' });
      expect(((await rows(PASSKEYS_TABLE)) as any[]).map((row) => row.credential_id)).toEqual(['seed-credential']);
      expect(await rows('claim_trace'), 'never stored, not even to be taken out again after the commit').toEqual([]);
    });

    // The refusal is at the entry of the method: no password check, no challenge taken, no new session key.
    it('TwoFactor.confirm() refuses inside a transaction of the app before it does anything, and works outside one afterwards', async () => {
      const keyBefore = await keyOfAccount(); // the sign-in wrote the account's first key
      const { secret } = await act('tf-begin');
      const answer = await act('tf-confirm', { code: twoFactorCode(secret), password: 'secret', inTransaction: true });

      expect(answer.threw).toMatch(/^TwoFactor\.confirm\(\) must run outside a database transaction on MySQL/);
      expect(await keyOfAccount(), 'the session key is not renewed').toBe(keyBefore);
      expect((await act('who')).id, 'the session stands').toBe(1);
      expect(await act('tf-confirm', { code: twoFactorCode(secret), password: 'secret' })).toEqual({ ok: true });
    });

    it('TwoFactor.begin() refuses inside a transaction of the app before it does anything, and works outside one afterwards', async () => {
      const answer = await act('tf-begin', { inTransaction: true });

      expect(answer.threw).toMatch(/^TwoFactor\.begin\(\) must run outside a database transaction on MySQL/);
      expect(await rows(TWO_FACTOR_TABLE), 'nothing is stored').toEqual([]);
      expect((await act('tf-begin')).secret).toEqual(expect.any(String));
    });

    it('TwoFactor.regenerateRecoveryCodes() refuses inside a transaction of the app before it does anything, and works outside one afterwards', async () => {
      const { secret } = await act('tf-begin');

      expect(await act('tf-confirm', { code: twoFactorCode(secret), password: 'secret' })).toEqual({ ok: true });
      const answer = await act('tf-regenerate', { password: 'secret', inTransaction: true });

      expect(answer.threw).toMatch(/^TwoFactor\.regenerateRecoveryCodes\(\) must run outside a database transaction on MySQL/);
      expect(await act('tf-regenerate', { password: 'secret' })).toEqual({ ok: true });
    });

    it('Passkeys.register() refuses inside a transaction of the app before it does anything, and works outside one afterwards', async () => {
      const keyBefore = await keyOfAccount();
      const device = softAuthenticator({ origin: ORIGIN, rpId: 'localhost', algorithm: 'ES256', synced: false });
      const response = device.register(await act('pk-options'));
      const answer = await act('pk-register', { response, name: 'Phone', password: 'secret', inTransaction: true });

      expect(answer.threw).toMatch(/^Passkeys\.register\(\) must run outside a database transaction on MySQL/);
      expect(await keyOfAccount()).toBe(keyBefore);
      expect((await act('who')).id).toBe(1);
      // The challenge of the options was not taken by the refused call: the same response still registers.
      expect(await act('pk-register', { response, name: 'Phone', password: 'secret' })).toEqual({ ok: true });
    });

    it('lets the same calls through when nothing ended', async () => {
      const { secret } = await act('tf-begin');

      expect(await act('tf-confirm', { code: twoFactorCode(secret), password: 'secret' })).toEqual({ ok: true });
      const device = softAuthenticator({ origin: ORIGIN, rpId: 'localhost', algorithm: 'ES256', synced: false });

      expect(
        await act('pk-register', { response: device.register(await act('pk-options')), name: 'Phone', password: 'secret' }),
      ).toEqual({ ok: true });
      expect(await act('email-request', { email: 'new@example.com', password: 'secret' })).toMatchObject({ ok: true });
      expect(world.applied).toEqual(['new@example.com']);
    });
  });

  describe('with a registry that mails a link first', () => {
    beforeAll(() => boot(true), 120_000);
    afterAll(() => stopApplication(), 60_000);
    beforeEach(async () => {
      world.delivered = [];
      world.applied = [];
      afterFirstRead = undefined;
      await connections.get<any>().updateTable('users').set({ session_key: null }).execute();
      await connections.get<any>().deleteFrom(EMAIL_CHANGES_TABLE).execute();
      await signedIn();
    });

    // Not a snapshot case: the key check is part of the statement that writes, which reads what is committed.
    it('EmailChange.request() stores no change and mails nothing for an account whose sessions ended meanwhile', async () => {
      afterFirstRead = ending;
      const answer = await act('email-request', { email: 'new@example.com', password: 'secret' });

      expect(answer.threw).toMatch(/needs a signed-in user/);
      expect(await rows(EMAIL_CHANGES_TABLE)).toEqual([]);
      expect(world.delivered).toEqual([]);
    });

    it('EmailChange.confirm() works inside a transaction of the app', async () => {
      expect(await act('email-request', { email: 'new@example.com', password: 'secret' })).toMatchObject({ ok: true });
      const token = world.delivered[0]!.token;

      expect(await act('email-confirm', { user: '1', token, inTransaction: true })).toEqual({ ok: true });
      expect(world.applied).toEqual(['new@example.com']);
      expect(await rows(EMAIL_CHANGES_TABLE), 'the link is used up').toEqual([]);
    });

    it('EmailChange.confirm() inside a transaction of the app: a taken address rolls the spent link back with it', async () => {
      expect(await act('email-request', { email: 'taken@example.com', password: 'secret' })).toMatchObject({ ok: true });
      const token = world.delivered[0]!.token;

      world.taken.add('taken@example.com');
      try {
        expect(await act('email-confirm', { user: '1', token, inTransaction: true, rollback: true })).toMatchObject({
          ok: false,
          kind: 'taken',
        });
      } finally {
        world.taken.clear();
      }

      expect(await rows(EMAIL_CHANGES_TABLE), 'the link is back with the rollback').toHaveLength(1);
    });

    it('EmailChange.request() twice at once for an account with no change leaves one row and mails both', async () => {
      const [first, second] = await Promise.all([
        act('email-request', { email: 'first@example.com', password: 'secret' }),
        act('email-request', { email: 'second@example.com', password: 'secret' }),
      ]);

      expect(first).toMatchObject({ ok: true });
      expect(second).toMatchObject({ ok: true });
      expect(await rows(EMAIL_CHANGES_TABLE)).toHaveLength(1);
      expect(world.delivered).toHaveLength(2);
    });

    // Not a snapshot case: the link is claimed by locking reads, which see what is committed.
    it('EmailChange.confirm() applies nothing for an account whose sessions ended meanwhile, and keeps the link', async () => {
      expect(await act('email-request', { email: 'new@example.com', password: 'secret' })).toMatchObject({ ok: true });
      const token = world.delivered[0]!.token;

      afterFirstRead = ending;
      const answer = await act('email-confirm', { user: '1', token });

      expect(answer).toMatchObject({ ok: false });
      expect(world.applied).toEqual([]);
      expect(await rows(EMAIL_CHANGES_TABLE)).toHaveLength(1);
    });
  });

  describe('with a pause between two requests', () => {
    beforeAll(() => boot(true, 3600), 120_000);
    afterAll(() => stopApplication(), 60_000);
    beforeEach(async () => {
      world.delivered = [];
      await connections.get<any>().updateTable('users').set({ session_key: null }).execute();
      await connections.get<any>().deleteFrom(EMAIL_CHANGES_TABLE).execute();
      await signedIn();
    });

    it('EmailChange.request() refuses inside a transaction of the app before it sets the pause, and sends the link outside one afterwards', async () => {
      const keyBefore = await keyOfAccount();
      const answer = await act('email-request', { email: 'new@example.com', password: 'secret', inTransaction: true });

      expect(answer.threw).toMatch(/^EmailChange\.request\(\) must run outside a database transaction on MySQL/);
      expect(await keyOfAccount()).toBe(keyBefore);
      expect((await act('who')).id).toBe(1);
      expect(world.delivered).toEqual([]);
      expect(await act('email-request', { email: 'new@example.com', password: 'secret' }), 'the pause was not set').toEqual({
        ok: true,
        pending: true,
      });
      expect(world.delivered, 'and the link went out').toHaveLength(1);
    });
  });
});
