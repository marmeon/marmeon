import { UserFactory } from '#modules/auth';
import { Database, sql } from '@marmeon/database/query';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';
import { ProfileLinkFactory } from './factories/ProfileLinkFactory.ts';
import { LoginActivityRepository } from './LoginActivityRepository.ts';
import { ProfileDirectory, type PeopleQuery, type Profile } from './ProfileDirectory.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

let app: TestApp;
let directory: ProfileDirectory;
beforeEach(async () => {
  app = await createTestApp(application, { database: 'refresh' });
  directory = app.make(ProfileDirectory);
});
afterEach(() => app.close());

/** Ids in the order of their digit: the database makes those of one millisecond in no order. */
const idOf = (digit: string) => `00000000-0000-7000-8000-00000000000${digit}`;
const day = (date: number) => new Date(Date.UTC(2026, 0, date));
const user = (name: string, values: { email_verified_at?: null; created_at?: Date } = {}) =>
  app.factory(UserFactory).create({ name, ...values });

describe('the read model of the profiles', () => {
  it('gives a profile its columns, its last sign-in and its links, and no secret', async () => {
    const ada = await user('Ada');
    const eve = await user('Eve');
    const link = { user_id: ada.id, url: 'https://example.com' };
    const links = app.factory(ProfileLinkFactory);
    const late = await links.create({ ...link, id: idOf('a'), label: 'Late', created_at: day(3) });
    const early = await links.create({ ...link, id: idOf('b'), label: 'Early', created_at: day(1) });
    const featured = await links.create({ ...link, id: idOf('c'), label: 'Featured', featured: true, created_at: day(2) });
    const hers = await links.create({ user_id: eve.id, id: idOf('d'), url: link.url, label: 'Eve’s', created_at: day(2) });
    await app.make(LoginActivityRepository).record(ada.id, day(5));

    const profile = await directory.profile(ada.public_id);
    const shown = ({ id, label, featured, updated_at }: typeof late) => ({
      id,
      user_id: ada.id,
      label,
      url: link.url,
      featured,
      updated_at,
    });

    expect(profile).toEqual({
      ...ada,
      activity: { last_login_at: day(5).toISOString() },
      links: [featured, early, late].map(shown),
    });
    expect(Object.keys(profile!)).not.toContain('password');
    expect(await directory.profile(eve.public_id)).toEqual({
      ...eve,
      activity: null,
      links: [{ ...shown(hers), user_id: eve.id }],
    });
    const kay = await user('Kay');
    expect(await directory.profile(kay.public_id)).toEqual({ ...kay, activity: null, links: [] });
    expect(await directory.links(ada.id)).toEqual(
      [early, featured, late].map(({ id, label }) => ({ id, user_id: ada.id, label, url: link.url })),
    );
    expect(await directory.links(eve.id)).toEqual([{ id: hers.id, user_id: eve.id, label: hers.label, url: link.url }]);
    expectTypeOf<Profile['activity']>().toEqualTypeOf<{ last_login_at: string } | null>();
    expectTypeOf<Profile['links'][number]>().toEqualTypeOf<{
      id: string;
      user_id: number;
      label: string;
      url: string;
      featured: boolean;
      updated_at: string;
    }>();
    // @ts-expect-error — a secret column is no part of a profile
    void ((of: Profile) => of.password);
  });

  it('lists links of one time by their id, in a profile and on their own', async () => {
    // The listing index ends in the id and would give that order by itself. The test's transaction brings it back.
    await app.make(Database).run(sql`drop index profile_links_listing_order`);
    const ada = await user('Ada');
    const link = { user_id: ada.id, url: 'https://example.com', created_at: day(1) };
    for (const digit of ['c', 'a', 'b']) await app.factory(ProfileLinkFactory).create({ ...link, id: idOf(digit), label: digit });

    expect((await directory.links(ada.id)).map((row) => row.label)).toEqual(['a', 'b', 'c']);
    expect((await directory.profile(ada.public_id))!.links.map((row) => row.label)).toEqual(['a', 'b', 'c']);
  });

  it('takes the database of its module, whose builder writes no users of auth and reads no sessions', () => {
    expectTypeOf<ConstructorParameters<typeof ProfileDirectory>>().toEqualTypeOf<[Database<'user-profile'>]>();
    // @ts-expect-error — users belong to auth, which exposes them for reading
    void ((db: Database<'user-profile'>) => db.update('users').set({ name: 'Ada' }).all().run());
    // @ts-expect-error — sessions belong to another module
    void ((db: Database<'user-profile'>) => db.from('sessions').rows());
  });

  it('sorts people by their name, up and down', async () => {
    for (const name of ['carol', 'alice', 'bob']) await user(name);
    const names = async (sort: PeopleQuery['sort']) =>
      (await directory.people({ q: '', sort })).data.map((person) => person.name);

    expect(await names('joined')).toEqual(['carol', 'alice', 'bob']);
    expect(await names('name')).toEqual(['alice', 'bob', 'carol']);
    expect(await names('-name')).toEqual(['carol', 'bob', 'alice']);
  });

  it('counts the links of one user, the members up to them, and those who confirmed their address', async () => {
    expect(await directory.stats(1)).toEqual({ links: 0, memberNumber: 0, members: 0 });
    expect(await directory.memberStats()).toEqual({ members: 0, verified: 0, newest: undefined });

    const ada = await user('Ada');
    const eve = await user('Eve', { email_verified_at: null });
    await app.factory(ProfileLinkFactory).create({ user_id: ada.id, label: 'Blog', url: 'https://example.com' });

    expect(await directory.stats(ada.id)).toEqual({ links: 1, memberNumber: 1, members: 2 });
    expect(await directory.stats(eve.id)).toEqual({ links: 0, memberNumber: 2, members: 2 });
    expect(await directory.memberStats()).toEqual({
      members: 2,
      verified: 1,
      newest: { public_id: eve.public_id, name: 'Eve', created_at: eve.created_at },
    });
  });

  it('lists the latest sign-ins first, from a time on, and by the id where two are the same', async () => {
    const [ada, alan, eve] = [await user('Ada'), await user('Alan'), await user('Eve')];
    const activity = app.make(LoginActivityRepository);
    await activity.record(ada.id, day(2));
    await activity.record(alan.id, day(2));
    await activity.record(eve.id, day(1));
    const names = async (since: Date | undefined, limit = 10) =>
      (await directory.recentSignIns({ since, limit })).map((row) => row.name);

    expect(await names(undefined)).toEqual(['Alan', 'Ada', 'Eve']);
    expect(await names(day(2))).toEqual(['Alan', 'Ada']);
    expect(await names(undefined, 1)).toEqual(['Alan']);
    expect(await directory.recentSignIns({ since: undefined, limit: 1 })).toEqual([
      { id: alan.id, public_id: alan.public_id, name: 'Alan', last_login_at: day(2).toISOString() },
    ]);
  });

  it('finds people by a part of their name, in any case, with every character taken literally', async () => {
    for (const name of ['100% Ada', 'ada_l', 'Ada!', 'Back\\slash', 'ada_l']) await user(name);
    const ids = async (q: string, sort: PeopleQuery['sort'] = 'joined') =>
      (await directory.people({ q, sort })).data.map(({ id, name }) => `${name} ${id}`);
    const all = await ids('');
    const [percent, first, bang, slash, second] = all;

    expect(all).toHaveLength(5);
    expect(await ids('ADA')).toEqual([percent, first, bang, second]);
    expect(await ids('%')).toEqual([percent]);
    expect(await ids('_')).toEqual([first, second]);
    expect(await ids('!')).toEqual([bang]);
    expect(await ids('\\')).toEqual([slash]);
    // Equal names: by the id, in the direction of the sort.
    expect(await ids('_', 'name')).toEqual([first, second]);
    expect(await ids('_', '-name')).toEqual([second, first]);
    expect((await directory.people({ q: '_', sort: 'joined', page: 2, per_page: 1 })).meta).toEqual({
      page: 2,
      perPage: 1,
      total: 2,
      lastPage: 2,
      from: 2,
      to: 2,
    });
  });
});
