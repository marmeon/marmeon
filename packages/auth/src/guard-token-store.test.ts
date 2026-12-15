import { secret as secretColumn, type Connections } from '@marmeon/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drivers, migratedConnections } from './__fixtures__/databases.ts';
import { snapshot } from './__fixtures__/table-sets.ts';
import { DatabaseAccessTokens, tokenCan } from './tokens.ts';

const config = { tokenPrefix: 'marmeon_' } as never;

// Also runs on MySQL when MARMEON_TEST_MYSQL_URL is set (`pnpm test:mysql`).

const APP = 'personal_access_tokens';
const OFFICE = 'office_personal_access_tokens';
const guardOf = (token: unknown) => (token as { guard?: string }).guard;
const options = { abilities: ['*'], expiresIn: null } as const;

describe.each(drivers)('access tokens of a guard on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let app: DatabaseAccessTokens;
  let office: DatabaseAccessTokens;
  let nowMs = Date.now();
  const clock = { now: () => nowMs };

  beforeAll(async () => {
    ({ connections, close } = await migratedConnections(driver, undefined, undefined, true));
    app = new DatabaseAccessTokens(connections, config, clock);
    office = new DatabaseAccessTokens(connections, config, clock, { table: OFFICE, guard: 'office' });
  }, 120_000);
  afterAll(() => close(), 60_000);
  beforeEach(async () => {
    nowMs = Date.now();
    await connections.get<any>().deleteFrom(APP).execute();
    await connections.get<any>().deleteFrom(OFFICE).execute();
  });

  it('finds a token of the guard only in the guard store, and an app token only in the app store, for the same user id', async () => {
    const mine = await office.create(1, 'office', options);
    const theirs = await app.create(1, 'app', options);

    expect(await office.find(mine.plainText)).toMatchObject({ id: mine.token.id, userId: 1 });
    expect(await app.find(mine.plainText)).toBeUndefined();
    expect(await app.find(theirs.plainText)).toMatchObject({ userId: 1, name: 'app' });
    expect(await office.find(theirs.plainText)).toBeUndefined();
  });

  it('does not find an app token whose hash row is copied verbatim into the guard table: the hash domain differs, not only the table', async () => {
    const { plainText } = await app.create(1, 'app', options);
    const db = connections.get<any>();
    const row = await db
      .selectFrom(APP)
      .selectAll()
      .select((eb: any) => secretColumn(eb, 'token_hash' as never))
      .executeTakeFirstOrThrow();

    await db
      .insertInto(OFFICE)
      .values({
        user_id: row.user_id,
        name: row.name,
        token_hash: row.token_hash,
        abilities: JSON.stringify(row.abilities),
        last_used_at: null,
        expires_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();

    expect(await db.selectFrom(OFFICE).select('id').execute()).toHaveLength(1);
    expect(await office.find(plainText)).toBeUndefined();
    expect(await app.find(plainText)).toBeDefined();
  });

  it('leaves the other table byte-identical on list, revoke, revokeAll, prune and revokeEveryone, both ways', async () => {
    const expired = { abilities: ['*'], expiresIn: { seconds: 1 } } as const;
    const a = await app.create(1, 'app', options);

    await app.create(1, 'app-expired', expired);
    const o = await office.create(1, 'office', options);

    await office.create(1, 'office-expired', expired);
    nowMs += 2000;

    const appBefore = await snapshot(connections, [APP]);

    expect(await office.list(1)).toHaveLength(2);
    expect(await office.revoke(1, o.token.id)).toBe(true);
    expect(await office.prune()).toBe(1);
    await office.create(1, 'two', options);
    await office.create(1, 'three', options);
    expect(await office.revokeAll(1)).toBe(2);
    await office.create(1, 'again', options);
    expect(await office.revokeEveryone()).toBe(1);
    expect(await snapshot(connections, [APP])).toBe(appBefore);

    await office.create(1, 'office', options);
    const officeBefore = await snapshot(connections, [OFFICE]);

    expect(await app.list(1)).toHaveLength(2);
    expect(await app.revoke(1, a.token.id)).toBe(true);
    expect(await app.prune()).toBe(1);
    await app.create(1, 'two', options);
    await app.create(1, 'three', options);
    expect(await app.revokeAll(1)).toBe(2);
    await app.create(1, 'again', options);
    expect(await app.revokeEveryone()).toBe(1);
    expect(await snapshot(connections, [OFFICE])).toBe(officeBefore);
  });

  it('notes the use of a token in its own table only, even when the other table has a token with the same id, and not twice within a minute', async () => {
    let a = await app.create(1, 'app', options);
    let o = await office.create(1, 'office', options);

    // The same id in both tables: the sequences only grow, so the lagging store catches up.
    for (let n = 0; n < 20 && a.token.id !== o.token.id; n++)
      if (Number(a.token.id) < Number(o.token.id)) a = await app.create(1, 'app', options);
      else o = await office.create(1, 'office', options);
    expect(a.token.id).toBe(o.token.id);
    expect(o.token.lastUsedAt).toBeNull();

    const appBefore = await snapshot(connections, [APP]);

    await office.touch(o.token);
    expect(await snapshot(connections, [APP])).toBe(appBefore);
    const used = await office.find(o.plainText);

    expect(used?.lastUsedAt).toBe(new Date(nowMs).toISOString());
    expect((await app.find(a.plainText))?.lastUsedAt).toBeNull();

    const officeBefore = await snapshot(connections, [OFFICE]);

    nowMs += 30_000;
    await office.touch(used!);
    expect(await snapshot(connections, [OFFICE]), 'no write within a minute').toBe(officeBefore);
    nowMs += 31_000;
    await office.touch(used!);
    expect(await snapshot(connections, [OFFICE]), 'a write after a minute').not.toBe(officeBefore);
    expect(await snapshot(connections, [APP])).toBe(appBefore);
  });

  it('marks the tokens of a guard with its name, and leaves the app tokens without a guard key', async () => {
    const mine = await office.create(1, 'office', options);
    const theirs = await app.create(1, 'app', options);

    expect(guardOf(mine.token)).toBe('office');
    expect(guardOf(await office.find(mine.plainText))).toBe('office');
    expect(guardOf((await office.list(1))[0])).toBe('office');
    expect('guard' in theirs.token).toBe(false);
    expect('guard' in (await app.find(theirs.plainText))!).toBe(false);
    expect('guard' in (await app.list(1))[0]!).toBe(false);
  });

  it('refuses a table or a guard name that is no plain name, with a TypeError at construction', () => {
    expect(() => new DatabaseAccessTokens(connections, config, clock, { table: 'x; drop' })).toThrow(TypeError);
    expect(() => new DatabaseAccessTokens(connections, config, clock, { table: OFFICE, guard: 'Web' })).toThrow(TypeError);
    expect(() => new DatabaseAccessTokens(connections, config, clock, { table: OFFICE, guard: 'a:b' })).toThrow(
      /guard's name is lower case letters/,
    );
  });

  it('refuses a guard without a table of its own, since its statements filter by user and id only', () => {
    expect(() => new DatabaseAccessTokens(connections, config, clock, { guard: 'office' })).toThrow(TypeError);
    expect(() => new DatabaseAccessTokens(connections, config, clock, { guard: 'office', table: APP })).toThrow(
      /table of its own/,
    );
  });

  it('keeps the app domain for a table alone, and tells its table', async () => {
    const other = new DatabaseAccessTokens(connections, config, clock, { table: OFFICE });
    const { plainText } = await app.create(1, 'app', options);

    expect(other.table).toBe(OFFICE);
    expect(app.table).toBe(APP);
    expect(guardOf((await other.create(1, 'x', options)).token)).toBeUndefined();
    expect(await other.find(plainText)).toBeUndefined();
  });

  it('answers tokenCan for a bare list of abilities', () => {
    expect(tokenCan({ abilities: ['a'] }, 'a')).toBe(true);
    expect(tokenCan({ abilities: ['a'] }, 'b')).toBe(false);
  });

  it('refuses an abilities value that is no list, so a string of abilities matches nothing', () => {
    expect(() => tokenCan({ abilities: 'x*' } as never, 'x')).toThrow(TypeError);
    expect(() => tokenCan({ abilities: '*' } as never, 'x')).toThrow(/tokenCan\(\)/);
  });
});
