import { UserFactory } from '#modules/auth';
import { Database } from '@marmeon/database';
import { all, coalesce, countOf, Database as QueryDatabase, exists, has, not, one, related, sql } from '@marmeon/database/query';
import { createTestApp } from '@marmeon/testing';
import { beforeAll, expect, expectTypeOf, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { ProfileLinkFactory } from './factories/ProfileLinkFactory.ts';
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

  /** Every name with how many of its users have signed in. */
  byName() {
    return this.#reads
      .from({ u: 'users' })
      .leftJoin({ a: 'login_activity' }, ({ u, a }) => a.user_id.eq(u.id))
      .groupBy(({ u }) => u.name)
      .orderBy(({ u }) => u.name)
      .select(({ u, a }, fn) => ({ name: u.name, signedIn: fn.count(a.user_id), last: fn.max(a.last_login_at) }))
      .rows();
  }

  /** For each user, how many of the same name signed in, or 0 where no two did: the counts are a query of their own. */
  namesakes() {
    const shared = this.#reads
      .from({ u: 'users' })
      .innerJoin({ a: 'login_activity' }, ({ u, a }) => a.user_id.eq(u.id))
      .groupBy(({ u }) => u.name)
      .having((_, fn) => fn.count().gt(1))
      .select(({ u }, fn) => ({ name: u.name, signedIn: fn.count() }));

    return this.#reads
      .from({ u: 'users' })
      .leftJoin({ s: shared }, ({ u, s }) => s.name.eq(u.name))
      .orderBy(({ u }) => u.name)
      .orderBy(({ u }) => u.id)
      .select(({ u, s }) => ({ name: u.name, signedIn: coalesce(s.signedIn, 0) }))
      .rows();
  }

  /** A statement of its own. */
  initials() {
    return this.#reads.rows(sql<{ initial: string }>`select substr(name, 1, ${1}) as initial from users order by name`);
  }

  never() {
    return this.#reads
      .from({ u: 'users' })
      .where(({ u }) => not(exists(this.#reads.from('login_activity').where((a) => a.user_id.eq(u.id)))))
      .orderBy(({ u }) => u.name)
      .select(({ u }) => ({ initial: sql<string>`substr(${u.name}, 1, ${1})` }))
      .rows();
  }
}

/** The profiles a page lists, each with what belongs to it. */
class Profiles {
  readonly #db: QueryDatabase<'user-profile'>;

  constructor(db: QueryDatabase<'user-profile'>) {
    this.#db = db;
  }

  linked(term?: string) {
    return this.#db
      .from('users')
      .where((u) => has(u, 'profile_links', (links) => links.whereIf(term, (link, text) => link.label.contains(text))))
      .orderBy((u) => countOf(u, 'profile_links'), 'desc')
      .orderBy((u) => u.id)
      .select((u) => ({
        name: u.name,
        total: countOf(u, 'profile_links'),
        activity: related(u, 'login_activity', (activity) => activity.select((a) => ({ at: a.last_login_at }))),
        links: related(u, 'profile_links', (links) =>
          links
            .orderBy((link) => link.label)
            .limit(2)
            .select((link) => ({
              label: link.label,
              owner: related(link, 'user', (user) => user.select((o) => ({ name: o.name }))),
            })),
        ),
        last: one(
          this.#db
            .from('profile_links')
            .where((link) => link.user_id.eq(u.id))
            .orderBy((link) => link.label, 'desc')
            .select((link) => all(link, { except: ['created_at', 'updated_at'] })),
        ),
      }))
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

it('counts what a join finds, and finds what a query inside another one does not', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create({ name: 'Ada' });
  const signIns = app.make(SignIns);

  const bob = await app.factory(UserFactory).create({ name: 'Bob' });

  await signIns.record(ada.id, new Date('2026-01-02T03:04:05Z'));

  expect(await signIns.byName()).toEqual([
    { name: 'Ada', signedIn: 1, last: '2026-01-02T03:04:05.000Z' },
    { name: 'Bob', signedIn: 0, last: null },
  ]);
  expect(await signIns.never()).toEqual([{ initial: 'B' }]);
  expect(await signIns.initials()).toEqual([{ initial: 'A' }, { initial: 'B' }]);

  const other = await app.factory(UserFactory).create({ name: 'Ada' });

  await signIns.record(other.id, new Date('2026-01-03T00:00:00Z'));
  await signIns.record(bob.id, new Date('2026-01-03T00:00:00Z'));
  // Bob's group has one sign-in, so having() drops it.
  expect(await signIns.namesakes()).toEqual([
    { name: 'Ada', signedIn: 2 },
    { name: 'Ada', signedIn: 2 },
    { name: 'Bob', signedIn: 0 },
  ]);
});

it('loads, counts and asks for what belongs to a row, in one query', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create({ name: 'Ada' });
  const bob = await app.factory(UserFactory).create({ name: 'Bob' });

  await app.factory(UserFactory).create({ name: 'Eve' });
  await app.make(SignIns).record(ada.id, new Date('2026-01-02T03:04:05Z'));
  const links = app.factory(ProfileLinkFactory);

  for (const [user_id, label] of [
    [bob.id, 'Blog'],
    [ada.id, 'Work'],
    [ada.id, 'Blog'],
    [ada.id, 'Talks'],
  ] as const)
    await links.create({ user_id, label, url: `https://example.com/${label}` });
  const profiles = app.make(Profiles);
  const [first, second, ...rest] = await profiles.linked();

  expect(rest).toEqual([]);
  expect(first).toEqual({
    name: 'Ada',
    total: 3,
    activity: { at: '2026-01-02T03:04:05.000Z' },
    links: [
      { label: 'Blog', owner: { name: 'Ada' } },
      { label: 'Talks', owner: { name: 'Ada' } },
    ],
    last: { id: expect.any(String), user_id: ada.id, label: 'Work', url: 'https://example.com/Work', featured: false },
  });
  expect(second).toMatchObject({ name: 'Bob', total: 1, activity: null, links: [{ label: 'Blog' }], last: { label: 'Blog' } });
  expect((await profiles.linked('talk')).map(({ name }) => name)).toEqual(['Ada']);
  expectTypeOf(first!.links).toEqualTypeOf<{ label: string; owner: { name: string } }[]>();
  expectTypeOf(first!.activity).toEqualTypeOf<{ at: string } | null>();
  // @ts-expect-error — a relation to a table of another module, which it does not expose
  void ((db: QueryDatabase<'user-profile'>) => db.from('users').select((u) => ({ signIns: related(u, 'sign_ins') })));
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
