/** The twin tables with a few authors and posts, for what is computed from several rows. */
import type { Kysely } from 'kysely';
import { appOf, freshConnections, type TestDriver } from '../../__fixtures__/databases.ts';
import type { Connections } from '../../connections.ts';
import { Migrator } from '../../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../../scripts/test/temp-dir.js';

const nothing = {
  email: null,
  age: null,
  active: null,
  price: null,
  wide: null,
  whole: null,
  big: null,
  ratio: null,
  seen_at: null,
  born_on: null,
  ref: null,
  raw: null,
  data: null,
  token: null,
  deleted_at: null,
};

/**
 * | id | name | age | active | price | seen_at | posts |
 * | --- | --- | --- | --- | --- | --- | --- |
 * | 1 | ada | 36 | true | 12.50 | October 1, 12:00 | 1 (a, 10), 2 (b, 3) |
 * | 2 | bob | 0 | false | 0.10 | October 2, 00:00 | 3 (a, 0) |
 * | 3 | cid | | | -3.25 | | |
 * | 4 | ada | 36 | true | | October 3, 00:00 | |
 *
 * Post 4 (c, 5) has no author, post 5 (b, 1) one that is not there.
 */
export async function authors(
  driver: TestDriver,
  use: string,
): Promise<{ connections: Connections; close: () => Promise<void> }> {
  const { connections, close } = await freshConnections(driver);
  const migrations = new URL('./migrations/', import.meta.url);

  await new Migrator(appOf([{ name: 'twins', migrations }], workspaceTempDir(`marmeon-query-${use}-`)), connections).migrate();
  const db: Kysely<any> = connections.get();

  await seedAuthors(db, driver);

  return { connections, close };
}

/** The rows alone, for a schema of more tables. */
export async function seedAuthors(db: Kysely<any>, driver: TestDriver): Promise<void> {
  await db
    .insertInto('twin_users')
    .values([
      {
        ...nothing,
        id: 1,
        name: 'ada',
        email: 'ada@x.io',
        age: 36,
        active: true,
        price: '12.50',
        ratio: 1.5,
        // SQLite keeps the text, so its form is another than that of the values.
        seen_at: driver === 'sqlite' ? '2026-10-01T14:00:00+02:00' : new Date('2026-10-01T12:00:00Z'),
        born_on: '1815-12-10',
        ref: '019a0000-0000-7000-8000-00000000000a',
        raw: Buffer.from([1, 2]),
        data: JSON.stringify({ a: 1 }),
        token: 'kept',
      },
      {
        ...nothing,
        id: 2,
        name: 'bob',
        age: 0,
        active: false,
        price: '0.10',
        ratio: -0.5,
        seen_at: new Date('2026-10-02T00:00:00Z'),
        born_on: '1990-01-01',
      },
      { ...nothing, id: 3, name: 'cid', price: '-3.25' },
      { ...nothing, id: 4, name: 'ada', age: 36, active: true, seen_at: new Date('2026-10-03T00:00:00Z') },
    ])
    .execute();
  await db
    .insertInto('twin_posts')
    .values([
      { id: 1, user_id: 1, title: 'a', views: 10 },
      { id: 2, user_id: 1, title: 'b', views: 3 },
      { id: 3, user_id: 2, title: 'a', views: 0 },
      { id: 4, user_id: null, title: 'c', views: 5 },
      { id: 5, user_id: 99, title: 'b', views: 1 },
    ])
    .execute();
}
