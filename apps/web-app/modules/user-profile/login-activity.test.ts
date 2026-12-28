import { UserFactory, UserRepository } from '#modules/auth';
import { defineModule, outsideTransaction } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { Database, sql } from '@marmeon/database/query';
import { abort, Controller, defineRoutes, everyone } from '@marmeon/http';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';
import { LoginActivityRepository } from './LoginActivityRepository.ts';
import { ProfileDirectory } from './ProfileDirectory.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

let app: TestApp;
afterEach(() => app.close());

const first = new Date('2026-01-02T03:04:05.678Z');
const second = new Date('2026-01-03T00:00:00.000Z');
const signIns = () => app.make(Database).from('login_activity').rows();

describe('when a user last signed in', () => {
  it('keeps one row for each user, with the time of the latest sign-in recorded', async () => {
    app = await createTestApp(application, { database: 'refresh' });
    const activity = app.make(LoginActivityRepository);
    const [ada, alan] = await app.factory(UserFactory).count(2).create();

    await activity.record(ada!.id, first);
    await activity.record(alan!.id, first);
    await activity.record(ada!.id, second);

    expect((await signIns()).toSorted((a, b) => a.user_id - b.user_id)).toEqual([
      { user_id: ada!.id, last_login_at: second.toISOString() },
      { user_id: alan!.id, last_login_at: first.toISOString() },
    ]);
  });

  it('takes the sign-ins of one user that arrive at once', async () => {
    app = await createTestApp(application, { database: 'isolated' });
    const activity = app.make(LoginActivityRepository);
    const ada = await app.factory(UserFactory).create();

    await Promise.all(Array.from({ length: 5 }, () => activity.record(ada.id, first)));

    expect(await signIns()).toEqual([{ user_id: ada.id, last_login_at: first.toISOString() }]);
  });

  // Only Postgres can have a second sign-in wait for the first one's row: SQLite has one connection.
  it.skipIf(process.env.DB_DRIVER !== 'pgsql')(
    'takes a second first sign-in that arrives before the first has committed',
    async () => {
      app = await createTestApp(application, { database: 'isolated' });
      const activity = app.make(LoginActivityRepository);
      const db = app.make(Database);
      const ada = await app.factory(UserFactory).create();
      let later!: Promise<void>;

      await app.make(Connections).transaction(async () => {
        await activity.record(ada.id, first);
        await outsideTransaction(async () => {
          later = activity.record(ada.id, second);
          await vi.waitFor(
            async () => {
              const waiting = await db.first(sql<{ inserts: number }>`
              select cast(count(*) as integer) as inserts from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock' and query like ${'insert into "login_activity"%'}
            `);

              expect(waiting).toEqual({ inserts: 1 });
            },
            { timeout: 3000 },
          );
        });
      });
      await later;

      expect(await signIns()).toEqual([{ user_id: ada.id, last_login_at: second.toISOString() }]);
    },
  );
});

/** One request that writes through both builders in one transaction: `UserRepository` on Kysely's, `LoginActivityRepository` on the other. */
class SignUpController extends Controller {
  /** What the handler read before the transaction ended. */
  static read: unknown;
  readonly #connections: Connections;
  readonly #users: UserRepository;
  readonly #activity: LoginActivityRepository;
  readonly #directory: ProfileDirectory;

  constructor(connections: Connections, users: UserRepository, activity: LoginActivityRepository, directory: ProfileDirectory) {
    super();
    this.#connections = connections;
    this.#users = users;
    this.#activity = activity;
    this.#directory = directory;
  }

  handle(ctx: { params: { id: string; publicId: string; outcome: string } }) {
    const id = Number(ctx.params.id);

    return this.#connections.transaction(async () => {
      await this.#users.update(id, { name: 'Ada King' });
      await this.#activity.record(id, second);
      SignUpController.read = await this.#directory.profile(ctx.params.publicId);
      if (ctx.params.outcome === 'fail') abort(409);

      return this.json({});
    });
  }
}

const fixtures = defineModule({
  name: 'sign-up-fixtures',
  routes: defineRoutes((Route) => {
    Route.authorize(everyone).post('/fixtures/sign-up/:id/:publicId/:outcome', SignUpController);
  }),
});

describe('one transaction over both query builders', () => {
  it('reads what either wrote before the commit, and a failed request takes both back', async () => {
    app = await createTestApp({ ...application, modules: [...application.modules!, fixtures] }, { database: 'isolated' });
    const ada = await app.factory(UserFactory).create({ name: 'Ada' });
    const directory = app.make(ProfileDirectory);
    const signUp = (outcome: 'fail' | 'keep') =>
      app.expectingJson().post(`/fixtures/sign-up/${ada.id}/${ada.public_id}/${outcome}`);
    const written = { name: 'Ada King', activity: { last_login_at: second.toISOString() } };

    await signUp('fail').assertStatus(409);

    expect(SignUpController.read).toMatchObject(written);
    expect(await directory.profile(ada.public_id)).toMatchObject({ name: 'Ada', activity: null });
    // The same request without the failure keeps both.
    await signUp('keep').assertOk();
    expect(await directory.profile(ada.public_id)).toMatchObject(written);
  });
});
