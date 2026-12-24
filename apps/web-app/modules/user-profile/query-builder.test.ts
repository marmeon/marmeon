import { UserFactory } from '#modules/auth';
import { Database } from '@marmeon/database';
import { Database as QueryDatabase } from '@marmeon/database/query';
import { createTestApp } from '@marmeon/testing';
import { beforeAll, expect, expectTypeOf, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

/** One class with both builders, as one that moves query by query has them. The import decides which is which. */
class SignIns {
  readonly #db: Database<'user-profile'>;
  readonly #reads: QueryDatabase<'user-profile'>;

  constructor(db: Database<'user-profile'>, reads: QueryDatabase<'user-profile'>) {
    this.#db = db;
    this.#reads = reads;
  }

  record(userId: number, at: Date) {
    return this.#db.insertInto('login_activity').values({ user_id: userId, last_login_at: at.toISOString() }).execute();
  }

  since(at: Date) {
    return this.#reads
      .from({ u: 'users' })
      .innerJoin({ a: 'login_activity' }, ({ u, a }) => a.user_id.eq(u.id))
      .where(({ a }) => a.last_login_at.gte(at))
      .where(({ u }) => u.created_at.lte(new Date()))
      .select(({ u, a }) => ({ name: u.name, at: a.last_login_at }))
      .rows();
  }
}

it('a module reads its own table and the users auth exposes, with the types of the generated schema', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const user = await app.factory(UserFactory).create({ name: 'Ada' });
  const signIns = app.make(SignIns);

  await signIns.record(user.id, new Date('2026-01-02T03:04:05Z'));
  const rows = await signIns.since(new Date('2026-01-01T00:00:00Z'));

  expect(rows).toEqual([{ name: 'Ada', at: '2026-01-02T03:04:05.000Z' }]);
  expectTypeOf(rows).toEqualTypeOf<{ name: string; at: string }[]>();
  expect(await signIns.since(new Date('2026-01-03T00:00:00Z'))).toEqual([]);
});

it('the module boundary holds for the builder too', () => {
  // @ts-expect-error — another module's table, which it does not expose
  void ((db: QueryDatabase<'user-profile'>) => db.from('sign_ins'));
  // @ts-expect-error — a secret of an exposed table is not asked for
  void ((db: QueryDatabase<'user-profile'>) => db.from('users').select((u) => ({ password: u.password.reveal() })));
  // @ts-expect-error — a typo in the module name
  void ((db: QueryDatabase<'user-profil'>) => db);

  // Without a module name: every table, and its own secrets when they are asked for.
  void ((db: QueryDatabase) => db.from('users').select((u) => ({ password: u.password.reveal() })));
});
