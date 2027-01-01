import { CacheServiceProvider } from '@marmeon/cache';
import {
  afterCommit,
  ConsoleLogger,
  createApplication,
  defineModule,
  err,
  ok,
  type Application,
  type Container,
  type Logger,
} from '@marmeon/core';
import { TestClock } from '@marmeon/core/testing';
import {
  Connections,
  DatabaseServiceProvider,
  Migrator,
  sql,
  type ConnectionOptions,
  type IsolationLevel,
} from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { Controller, HttpServiceProvider, type HttpContext } from '@marmeon/http';
import { createHttpKernel, ServerServiceProvider } from '@marmeon/server';
import { CsrfProtection, Session, SessionServiceProvider } from '@marmeon/session';
import { expect } from 'vitest';
import { Auth, AUTH_SESSION_KEYS } from '../auth.ts';
import { migratedConnections, type AuthDriver } from '../__fixtures__/databases.ts';
import {
  AuthServiceProvider,
  combineFactors,
  DatabaseEmailChanges,
  EmailChange,
  EmailChangeStore,
  Hasher,
  TwoFactorState,
  TwoFactorStore,
  UserProvider,
  type Credentials,
  type PasswordHash,
} from '../index.ts';
import { PASSKEYS_TABLE, PasskeyStore } from '../passkeys/store.ts';
import { Passkeys } from '../passkeys/passkeys.ts';
import { PasskeyServiceProvider } from '../passkeys/provider.ts';
import { TwoFactor } from '../two-factor/two-factor.ts';
import { openRoutes } from './open-routes.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';

interface TestUser {
  id: number;
  name: string;
  email: string;
}

declare module '../user.ts' {
  interface AuthTypes {
    user: TestUser;
  }
}

const silent: Logger = Object.assign(new ConsoleLogger(), { debug() {}, info() {} });

export const ada: TestUser = { id: 1, name: 'Ada', email: 'ada@example.com' };
export const ORIGIN = 'http://localhost:3000';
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

/** What the `inTransaction` option of `/act` takes besides itself. */
interface InTransaction {
  /** Which connections open the transaction; the app's by default. */
  readonly on?: 'other';
  readonly level?: IsolationLevel;
  /** Ends every session of the account: after the transaction's first read, or after the call and before the commit. */
  readonly end?: 'before' | 'after';
  /** The call runs from `afterCommit()` of the transaction. */
  readonly afterCommit?: boolean;
  /** Rolls the transaction back after the call. */
  readonly rollback?: boolean;
}

/** What the controller needs of the booted app, bound as an instance: what the app's side of the email change did, and the transactions. */
class Stage {
  connections!: Connections;
  other!: Connections;
  ending!: () => Promise<void>;
  readonly world = { delivered: [] as { token: string }[], applied: [] as string[], taken: new Set<string>() };
}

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
  readonly #stage: Stage;
  constructor(passkeys: Passkeys, twoFactor: TwoFactor, emailChange: EmailChange, auth: Auth, session: Session, stage: Stage) {
    super();
    this.#passkeys = passkeys;
    this.#twoFactor = twoFactor;
    this.#emailChange = emailChange;
    this.#auth = auth;
    this.#session = session;
    this.#stage = stage;
  }

  async handle(ctx: HttpContext) {
    const { method } = ctx.params as { method: string };
    const body = (await ctx.input()) as Record<string, any>;
    const { world } = this.#stage;
    const apply = async (_id: unknown, email: string, verifiedAt: Date | null) => {
      world.applied.push(email);
      if (world.taken.has(email)) return err({ kind: 'duplicate' } as const);

      return ok({ email, verifiedAt });
    };
    // `inTransaction`: the call runs inside a transaction of the app (see `InTransaction`).
    const inApp = async <T>(run: () => Promise<T>): Promise<T> => {
      if (body.inTransaction !== true) return run();
      const { on, level, end, rollback, afterCommit: deferred } = body as InTransaction;
      const connections = on === 'other' ? this.#stage.other : this.#stage.connections;
      const options = level === undefined ? {} : { isolationLevel: level };

      await this.#auth.user(); // loaded before the transaction, as a route's middleware does
      if (deferred === true) {
        let answer!: T;

        await connections.transaction(
          () =>
            afterCommit(async () => {
              answer = await run();
            }),
          options,
        );

        return answer;
      }

      try {
        return await connections.transaction(async () => {
          if (end !== undefined) await connections.get<any>().selectFrom('users').select('id').execute(); // takes the snapshot
          if (end === 'before') await this.#stage.ending();
          const answer = await run();

          if (end === 'after') await this.#stage.ending();
          if (rollback === true) throw new RolledBack(answer);

          return answer;
        }, options);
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

const MIGRATIONS = new URL('../__fixtures__/migrations/', import.meta.url);

/** The app's database: a fresh one on a server, or a file under `root` on SQLite (`other` opens it too). */
async function database(driver: AuthDriver, root: string) {
  if (driver !== 'sqlite') {
    const migrated = await migratedConnections(driver);
    const { url } = migrated.connections.options() as { url: string };

    return { options: { driver, url }, env: { DB_DRIVER: driver, DB_URL: url }, close: migrated.close };
  }

  const file = `${root}/claims.sqlite`;
  const options = { driver, database: file };
  const connections = new Connections({ connections: { default: options }, root: '/', logger: silent });

  await new Migrator(
    { modules: [{ name: 'auth', migrations: MIGRATIONS }], root: '/' } as unknown as Application,
    connections,
  ).migrate();
  await connections.destroy();

  return { options, env: { DB_DRIVER: driver, DB_DATABASE: file }, close: async () => {} };
}

/**
 * An app with the services that store something for the signed-in account, on a database of `driver`, with one account and
 * `POST /act/:method` to call them. `other` is a second set of connections to the same database, as another process has it.
 */
export async function bootClaimsApp(
  driver: AuthDriver,
  { privateRegistration, throttleSeconds = 0 }: { privateRegistration: boolean; throttleSeconds?: number },
) {
  const root = workspaceTempDir('marmeon-claims-');
  // The application selects the driver itself on a migrated database: the stores of the auth provider are the ones it makes.
  const db = await database(driver, root);
  const other = new Connections({
    connections: { default: driver === 'sqlite' ? db.options : ({ ...db.options, poolMax: 2 } as ConnectionOptions) },
    root: '/',
    logger: silent,
  });
  const users = new TableUsers();
  const stage = new Stage();
  const application = await createApplication(
    {
      root,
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
      modules: [defineModule({ name: 'claims-test', routes, migrations: MIGRATIONS })],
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
        ...db.env,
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
        container.instance(Stage, stage);
        container.instance(UserProvider, users as UserProvider);
        container.singleton(EmailChangeStore, DatabaseEmailChanges);
        container.singleton(TwoFactorState, (c) => combineFactors(c.make(TwoFactorStore), c.make(PasskeyStore)));
        container.scoped(TwoFactor);
      },
    },
  );
  const connections = application.container.make(Connections);
  const ending = async () =>
    void (await other.get<any>().updateTable('users').set({ session_key: ENDED_KEY }).where('id', '=', ada.id).execute());

  expect(connections.options()).toMatchObject({ driver });
  Object.assign(stage, { connections, other, ending });
  users.connections = connections;
  users.hash = await application.container.make(Hasher).make('secret');

  /** `afterFirstRead` runs once, right after the next outermost transaction's first read: a request of another process lands there. */
  const hooks: { afterFirstRead?: (() => Promise<void>) | undefined } = {};
  const original = connections.transaction.bind(connections) as (
    work: () => Promise<unknown>,
    options?: unknown,
  ) => Promise<unknown>;

  (connections as any).transaction = (work: () => Promise<unknown>, options?: unknown) =>
    original(async () => {
      const hook = hooks.afterFirstRead;

      hooks.afterFirstRead = undefined;
      if (hook !== undefined) {
        await connections.get<any>().selectFrom('users').select('id').execute(); // the snapshot of a transaction at REPEATABLE READ
        await hook();
      }

      return work();
    }, options);

  const kernel = createHttpKernel(application);
  let session: string[] = [];

  await connections.get<any>().insertInto('users').values({ id: ada.id, session_key: null }).execute();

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
  }

  const keyOfAccount = async () =>
    (
      await sql<{ session_key: string | null }>`select session_key from users where id = ${ada.id}`.execute(
        connections.get<any>(),
      )
    ).rows[0]!.session_key;
  const rows = (table: string) => connections.get<any>().selectFrom(table).selectAll().execute() as Promise<any[]>;
  const stop = async () => {
    await application.shutdown();
    await other.destroy();
    await db.close();
  };

  return {
    application,
    connections,
    other,
    users,
    world: stage.world,
    hooks,
    ending,
    send,
    act,
    signedIn,
    keyOfAccount,
    rows,
    stop,
  };
}

export type ClaimsApp = Awaited<ReturnType<typeof bootClaimsApp>>;
