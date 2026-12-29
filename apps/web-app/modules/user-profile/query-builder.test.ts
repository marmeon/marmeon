import { UserFactory } from '#modules/auth';
import { Connections, Database } from '@marmeon/database';
import {
  all,
  coalesce,
  constant,
  countOf,
  cursorPaginate,
  Database as QueryDatabase,
  exists,
  has,
  InvalidCursorError,
  not,
  one,
  paginate,
  related,
  Repository,
  sql,
  type PageRequest,
} from '@marmeon/database/query';
import { Encrypter } from '@marmeon/encryption';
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
  /** Of no module: only this one sends whole statements. */
  readonly #whole: QueryDatabase;
  readonly #connections: Connections;

  constructor(
    db: Database<'user-profile'>,
    reads: QueryDatabase<'user-profile'>,
    whole: QueryDatabase,
    connections: Connections,
  ) {
    this.#db = db;
    this.#reads = reads;
    this.#whole = whole;
    this.#connections = connections;
  }

  /** Puts the sign-ins of a user on `at`, with their rows locked between the read and the write. */
  reset(userId: number, at: Date) {
    return this.#connections.transaction(async () => {
      const held = await this.#reads
        .from('login_activity')
        .where((a) => a.user_id.eq(userId))
        .forUpdate()
        .rows();

      await this.move(userId, at);

      return held.length;
    });
  }

  /** The sign-ins of a user one by one, so that many are never all in memory; the signal ends the read. */
  async *times(userId: number, signal: AbortSignal) {
    const query = this.#reads
      .from('login_activity')
      .where((a) => a.user_id.eq(userId))
      .orderBy((a) => a.last_login_at);

    for await (const { last_login_at } of query.stream({ signal })) yield last_login_at;
  }

  record(userId: number, at: Date) {
    return this.#db.insertInto('login_activity').values({ user_id: userId, last_login_at: at.toISOString() }).execute();
  }

  /** Several rows in one call, all or none. */
  recordAll(userIds: readonly number[], at: Date) {
    return this.#reads
      .insertInto('login_activity')
      .values(userIds.map((user_id) => ({ user_id, last_login_at: at })))
      .run();
  }

  /** Records sign-ins of users who may have one already: the later time stays. */
  keepLatest(userIds: readonly number[], at: Date) {
    return this.#reads
      .insertInto('login_activity')
      .values(userIds.map((user_id) => ({ user_id, last_login_at: at })))
      .onConflict((a) => a.user_id)
      .doUpdate((a, excluded) => ({
        last_login_at: sql<string>`case when ${a.last_login_at} < ${excluded.last_login_at} then ${excluded.last_login_at} else ${a.last_login_at} end`,
      }))
      .run();
  }

  move(userId: number, at: Date) {
    return this.#reads
      .update('login_activity')
      .set({ last_login_at: at })
      .where((a) => a.user_id.eq(userId))
      .run();
  }

  forget(before: Date) {
    return this.#reads
      .deleteFrom('login_activity')
      .where((a) => a.last_login_at.lt(before))
      .run();
  }

  /** Moves a user's sign-ins up to `at` where they are older: computed from the row. */
  atLeast(userId: number, at: Date) {
    return this.#reads
      .update('login_activity')
      .set((a) => ({
        last_login_at: sql<string>`case when ${a.last_login_at} < ${at} then ${at} else ${a.last_login_at} end`,
      }))
      .where((a) => a.user_id.eq(userId))
      .run();
  }

  /** Deletes a user's sign-ins and gives them back. */
  take(userId: number) {
    return this.#reads
      .deleteFrom('login_activity')
      .where((a) => a.user_id.eq(userId))
      .returning((a) => ({ user: a.user_id, at: a.last_login_at }))
      .rows();
  }

  forgetAll() {
    return this.#reads.deleteFrom('login_activity').all().run();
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
    return this.#whole.rows(sql<{ initial: string }>`select substr(name, 1, ${1}) as initial from users order by name`);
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
  readonly #encrypter: Encrypter;

  constructor(db: QueryDatabase<'user-profile'>, encrypter: Encrypter) {
    this.#db = db;
    this.#encrypter = encrypter;
  }

  #links(userId: number) {
    return this.#db
      .from('profile_links')
      .where((link) => link.user_id.eq(userId))
      .select((link) => ({ id: link.id, label: link.label }));
  }

  /** The links of a user by number, sorted by their label. */
  page(userId: number, request: PageRequest) {
    return paginate(
      this.#links(userId)
        .orderBy((link) => link.label)
        .orderBy((link) => link.id),
      request,
    );
  }

  /** The links of a user, a few more at a time. */
  more(userId: number, cursor?: string | null) {
    return cursorPaginate(this.#links(userId), {
      column: 'label',
      perPage: 2,
      cursor,
      encrypter: this.#encrypter,
      name: 'links',
    });
  }

  /** What there is to tell about a user, out of two tables. */
  trail(userId: number) {
    return this.#db
      .from('login_activity')
      .where((a) => a.user_id.eq(userId))
      .select((a) => ({ kind: constant('sign-in'), at: a.last_login_at, label: constant(null) }))
      .unionAll((db) =>
        db
          .from('profile_links')
          .where((link) => link.user_id.eq(userId))
          .select((link) => ({ kind: constant('link'), label: link.label, at: link.created_at })),
      )
      .orderBy((row) => row.kind)
      .orderBy((row) => row.label)
      .rows();
  }

  /** Who has the most links, everyone where several do. The counts are read twice, so they have a name. */
  mostLinked() {
    return this.#db
      .cte('counted', (db) =>
        db
          .from({ link: 'profile_links' })
          .groupBy(({ link }) => link.user_id)
          .select(({ link }, fn) => ({ user_id: link.user_id, links: fn.count() })),
      )
      .cte('most', (db) => db.from({ c: 'counted' }).select(({ c }, fn) => ({ links: fn.max(c.links) })))
      .from({ u: 'users' })
      .innerJoin({ c: 'counted' }, ({ u, c }) => c.user_id.eq(u.id))
      .innerJoin({ m: 'most' }, ({ c, m }) => m.links.eq(c.links))
      .orderBy(({ u }) => u.id)
      .select(({ u, c }) => ({ name: u.name, links: c.links }))
      .rows();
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

/** The links that are shown first. What `query()` leaves out is neither read nor changed by its id. */
class FeaturedLinks extends Repository<'profile_links'> {
  static table = 'profile_links' as const;

  override query() {
    return super.query().where((link) => link.featured.eq(true));
  }

  labels(userId: number) {
    return this.query()
      .where((link) => link.user_id.eq(userId))
      .orderBy((link) => link.label)
      .select((link) => ({ label: link.label }))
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

it('locks what it changes, and reads row by row until the signal fires', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const { id } = await app.factory(UserFactory).create({ name: 'Ada' });
  const signIns = app.make(SignIns);
  const at = new Date('2026-01-02T03:04:05Z');

  await signIns.record(id, at);
  expect(await signIns.reset(id, at)).toBe(1);
  // The Postgres driver reads no row by row: cursorPaginate() reads there in parts.
  if (process.env.DB_DRIVER === 'pgsql') {
    await expect(signIns.times(id, new AbortController().signal).next()).rejects.toThrow('stream() reads row by row on SQLite');

    return;
  }

  const stop = new AbortController();
  const reason = new Error('enough');
  const seen: string[] = [];
  const read = async () => {
    for await (const time of signIns.times(id, stop.signal)) {
      seen.push(time);
      stop.abort(reason);
    }
  };

  await expect(read()).rejects.toBe(reason);
  expect(seen).toEqual([at.toISOString()]);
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

it('reads a list in pages, by number and by cursor', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const { id } = await app.factory(UserFactory).create({ name: 'Ada' });

  for (const label of ['Work', 'Blog', 'Talks'])
    await app.factory(ProfileLinkFactory).create({ user_id: id, label, url: `https://example.com/${label}` });
  const profiles = app.make(Profiles);
  const { data, meta } = await profiles.page(id, { page: 2, perPage: 2 });

  expect(data.map(({ label }) => label)).toEqual(['Work']);
  expect(meta).toEqual({ page: 2, perPage: 2, total: 3, lastPage: 2, from: 3, to: 3 });

  const first = await profiles.more(id);
  const second = await profiles.more(id, first.meta.nextCursor);

  expect([...first.data, ...second.data].map(({ label }) => label)).toEqual(['Blog', 'Talks', 'Work']);
  expect(second.meta.nextCursor).toBeNull();
  await expect(profiles.more(id, 'made up')).rejects.toBeInstanceOf(InvalidCursorError);
});

it('a repository reads and writes the rows of its query() alone', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const { id: user_id } = await app.factory(UserFactory).create({ name: 'Ada' });
  const links = app.factory(ProfileLinkFactory);
  const shown = await links.create({ user_id, label: 'Work', url: 'https://example.com/work', featured: true });
  const other = await links.create({ user_id, label: 'Blog', url: 'https://example.com/blog', featured: false });
  const featured = app.make(FeaturedLinks);

  expect(await featured.labels(user_id)).toEqual([{ label: 'Work' }]);
  expect(await featured.find(other.id)).toBeUndefined();
  expect(await featured.update(other.id, { label: 'Changed' })).toBeUndefined();
  expect(await featured.delete(other.id)).toBe(false);
  expect(await featured.update(shown.id, { label: 'Talks' })).toMatchObject({ id: shown.id, label: 'Talks', featured: true });
  expect(await featured.delete(shown.id)).toBe(true);
  expect(
    await app
      .make(QueryDatabase)
      .from('profile_links')
      .select(({ label }) => ({ label }))
      .rows(),
  ).toEqual([{ label: 'Blog' }]);
  expectTypeOf(featured.labels(user_id)).resolves.toEqualTypeOf<{ label: string }[]>();
});

it('puts the rows of two tables together', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const { id } = await app.factory(UserFactory).create({ name: 'Ada' });
  const at = new Date('2026-01-02T03:04:05Z');

  await app.make(SignIns).record(id, at);
  await app.factory(ProfileLinkFactory).create({ user_id: id, label: 'Blog', url: 'https://example.com/blog' });
  const trail = await app.make(Profiles).trail(id);

  expect(trail.map(({ kind, label }) => [kind, label])).toEqual([
    ['link', 'Blog'],
    ['sign-in', null],
  ]);
  expect(trail[1]!.at).toBe(at.toISOString());
  expectTypeOf(trail[0]!.kind).toEqualTypeOf<'sign-in' | 'link'>();
  expectTypeOf(trail[0]!.label).toEqualTypeOf<string | null>();
});

it('reads a named query twice in one statement', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const profiles = app.make(Profiles);

  expect(await profiles.mostLinked()).toEqual([]);

  for (const [name, labels] of [
    ['Ada', ['Blog', 'Work']],
    ['Bob', ['Blog']],
    ['Eve', ['Talks', 'Work']],
  ] as const) {
    const { id } = await app.factory(UserFactory).create({ name });

    for (const label of labels)
      await app.factory(ProfileLinkFactory).create({ user_id: id, label, url: `https://example.com/${label}` });
  }
  const most = await profiles.mostLinked();

  expect(most).toEqual([
    { name: 'Ada', links: 2 },
    { name: 'Eve', links: 2 },
  ]);
  expectTypeOf(most).toEqualTypeOf<{ name: string; links: number }[]>();
  // @ts-expect-error — a named query reads no table of another module either
  void ((db: QueryDatabase<'user-profile'>) => db.cte('theirs', (inner) => inner.from('sign_ins')));
});

it('writes the rows of its own table, and says how many', async () => {
  const app = await createTestApp(application, { database: 'refresh' });
  const ada = await app.factory(UserFactory).create({ name: 'Ada' });
  const bob = await app.factory(UserFactory).create({ name: 'Bob' });
  const signIns = app.make(SignIns);
  const all = new Date('2026-01-01T00:00:00Z');

  expect(await signIns.recordAll([ada.id, bob.id], new Date('2026-01-02T03:04:05Z'))).toBe(2);
  expect(await signIns.move(bob.id, new Date('2026-01-05T00:00:00Z'))).toBe(1);
  expect(await signIns.forget(new Date('2026-01-03T00:00:00Z'))).toBe(1);
  expect(await signIns.since(all)).toEqual([{ name: 'Bob', at: '2026-01-05T00:00:00.000Z' }]);
  expect(await signIns.recordAll([], all)).toBe(0);
  expect(await signIns.atLeast(bob.id, new Date('2026-01-04T00:00:00Z'))).toBe(1);
  expect(await signIns.since(all)).toEqual([{ name: 'Bob', at: '2026-01-05T00:00:00.000Z' }]);
  expect(await signIns.atLeast(bob.id, new Date('2026-01-06T00:00:00Z'))).toBe(1);
  expect(await signIns.since(all)).toEqual([{ name: 'Bob', at: '2026-01-06T00:00:00.000Z' }]);
  expect(await signIns.keepLatest([ada.id, bob.id], new Date('2026-01-05T00:00:00Z'))).toBe(2);
  expect((await signIns.since(all)).toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: 'Ada', at: '2026-01-05T00:00:00.000Z' },
    { name: 'Bob', at: '2026-01-06T00:00:00.000Z' },
  ]);
  const later = new Date('2026-01-07T00:00:00Z');

  expect(await signIns.keepLatest([ada.id], later)).toBe(1);
  expect((await signIns.since(all)).find((row) => row.name === 'Ada')?.at).toBe(later.toISOString());
  await signIns.take(ada.id);
  await signIns.record(ada.id, all);
  expect(await signIns.take(ada.id)).toEqual([{ user: ada.id, at: all.toISOString() }]);
  expect(await signIns.forgetAll()).toBe(1);
  expect(await signIns.since(all)).toEqual([]);
});

it('the module boundary holds for the builder too', () => {
  // @ts-expect-error — another module's table, which it does not expose
  void ((db: QueryDatabase<'user-profile'>) => db.from('sign_ins'));
  // @ts-expect-error — a secret of an exposed table is not asked for
  void ((db: QueryDatabase<'user-profile'>) => db.from('users').select((u) => ({ password: u.password.reveal() })));
  // @ts-expect-error — a table another module exposes is read, never written
  void ((db: QueryDatabase<'user-profile'>) => db.deleteFrom('users'));
  // @ts-expect-error — a typo in the module name
  void ((db: QueryDatabase<'user-profil'>) => db);

  // Without a module name: every table, and its own secrets when they are asked for.
  void ((db: QueryDatabase) => db.from('users').select((u) => ({ password: u.password.reveal() })));
});
