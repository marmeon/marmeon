/** The authors with groups, notes and badges: tables that relate to each other in every way a foreign key can say. */
import type { Kysely } from 'kysely';
import { appOf, freshConnections, type TestDriver } from '../../__fixtures__/databases.ts';
import type { Connections } from '../../connections.ts';
import type { Generated, Secret, Timestamp } from '../../index.ts';
import { Migrator } from '../../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../../scripts/test/temp-dir.js';
import { seedAuthors } from './authors.ts';
import type { TwinTables } from './twins.ts';

export interface KinTables extends TwinTables {
  kin_groups: { id: Generated<number>; name: string; lead_id: number | null };
  kin_members: { group_id: number; user_id: number; deleted_at: Timestamp | null };
  kin_notes: {
    id: Generated<number>;
    group_id: number;
    user_id: number | null;
    parent_id: number | null;
    body: string | null;
    rank: number | null;
    done: boolean;
  };
  kin_badges: { user_id: number; label: string };
  kin_keys: { token: Secret<string>; user_id: number; name: string };
  kin_docs: { id: string; title: string };
  kin_pages: { id: Generated<number>; doc_id: string; number: number };
}

type Belongs<T, F, Nullable> = { kind: 'belongsTo'; table: T; foreignKey: F; localKey: F; targetKey: 'id'; nullable: Nullable };
type Many<T, F> = { kind: 'hasMany'; table: T; foreignKey: F; localKey: 'id'; targetKey: F };
type Through<T, F, R> = {
  kind: 'belongsToMany';
  table: T;
  pivot: 'kin_members';
  foreignKey: F;
  relatedKey: R;
  localKey: 'id';
  targetKey: 'id';
};

declare module '../../types.ts' {
  // What `db:types` writes for these tables.
  interface Relations {
    kin_groups: {
      kin_members: Many<'kin_members', 'group_id'>;
      lead: Belongs<'twin_users', 'lead_id', true>;
      notes: Many<'kin_notes', 'group_id'>;
      twin_users: Through<'twin_users', 'group_id', 'user_id'>;
    };
    kin_members: { group: Belongs<'kin_groups', 'group_id', false>; user: Belongs<'twin_users', 'user_id', true> };
    kin_notes: {
      group: Belongs<'kin_groups', 'group_id', false>;
      parent: Belongs<'kin_notes', 'parent_id', true>;
      replies: Many<'kin_notes', 'parent_id'>;
      user: Belongs<'twin_users', 'user_id', true>;
    };
    kin_badges: { user: Belongs<'twin_users', 'user_id', true> };
    kin_keys: { user: Belongs<'twin_users', 'user_id', true> };
    kin_docs: { pages: Many<'kin_pages', 'doc_id'> };
    kin_pages: { doc: Belongs<'kin_docs', 'doc_id', false> };
    twin_users: {
      badge: {
        kind: 'hasOne';
        table: 'kin_badges';
        foreignKey: 'user_id';
        localKey: 'id';
        targetKey: 'user_id';
        nullable: true;
      };
      kin_groups: Through<'kin_groups', 'user_id', 'group_id'>;
      keys: Many<'kin_keys', 'user_id'>;
      kin_members: Many<'kin_members', 'user_id'>;
      led: Many<'kin_groups', 'lead_id'>;
      notes: Many<'kin_notes', 'user_id'>;
    };
  }
}

/** What `eve` holds in the secret column, and user 1 as a key. */
export const SECRET = 'ab'.repeat(32);

export const kinMigrations = [
  { name: 'twins', migrations: new URL('./migrations/', import.meta.url) },
  { name: 'kin', migrations: new URL('./kin/', import.meta.url) },
];

/**
 * Users 1 to 4 are the {@link seedAuthors}; user 5, `eve`, is soft-deleted and has a secret.
 *
 * | group | lead | members |
 * | --- | --- | --- |
 * | 1 `one` | 1 | 1, 2, 4, 5; 3 was removed (soft-deleted pivot) |
 * | 2 `two` | 5 | 2 |
 * | 3 `none` | | |
 *
 * | note | group | user | parent | body | rank | done |
 * | --- | --- | --- | --- | --- | --- | --- |
 * | 1 | 1 | 1 | | a | 2 | true |
 * | 2 | 1 | 1 | 1 | b | | false |
 * | 3 | 1 | 2 | 1 | c | 1 | false |
 * | 4 | 1 | | 2 | d | 2 | true |
 * | 5 | 2 | 5 | | | 2 | false |
 */
export async function kin(driver: TestDriver, use: string): Promise<{ connections: Connections; close: () => Promise<void> }> {
  const { connections, close } = await freshConnections(driver);

  await new Migrator(appOf(kinMigrations, workspaceTempDir(`marmeon-query-${use}-`)), connections).migrate();
  const db: Kysely<any> = connections.get();
  const add = (table: string, rows: object[]) => db.insertInto(table).values(rows).execute();

  await seedAuthors(db, driver);
  await add('twin_users', [
    {
      id: 5,
      name: 'eve',
      email: 'e"v\\e\n\u00e9@x.io',
      age: -1,
      active: false,
      price: '99999999.99',
      wide: '12345678901.1234',
      whole: '900719925474099',
      big: 9007199254740991,
      ratio: 0.1,
      seen_at: new Date('2026-10-01T12:00:00.123Z'),
      born_on: '2000-02-29',
      ref: '019a0000-0000-7000-8000-00000000000B',
      raw: Buffer.from([0, 255, 92, 34]),
      data: JSON.stringify(['[1]', { a: null }, 1.5, true]),
      token: SECRET,
      deleted_at: new Date('2026-01-01T00:00:00Z'),
    },
  ]);
  await add('kin_groups', [
    { id: 1, name: 'one', lead_id: 1 },
    { id: 2, name: 'two', lead_id: 5 },
    { id: 3, name: 'none', lead_id: null },
  ]);
  await add('kin_members', [
    ...[1, 2, 4, 5].map((user_id) => ({ group_id: 1, user_id, deleted_at: null })),
    { group_id: 1, user_id: 3, deleted_at: new Date('2026-01-01T00:00:00Z') },
    { group_id: 2, user_id: 2, deleted_at: null },
  ]);
  const note = (
    id: number,
    group_id: number,
    user_id: number | null,
    parent_id: number | null,
    body: string | null,
    rank: number | null,
    done: boolean,
  ) => ({ id, group_id, user_id, parent_id, body, rank, done });

  await add('kin_notes', [
    note(1, 1, 1, null, 'a', 2, true),
    note(2, 1, 1, 1, 'b', null, false),
    note(3, 1, 2, 1, 'c', 1, false),
    note(4, 1, null, 2, 'd', 2, true),
    note(5, 2, 5, null, null, 2, false),
  ]);
  await add('kin_badges', [
    { user_id: 1, label: 'gold' },
    { user_id: 5, label: 'lost' },
  ]);
  await add('kin_keys', [
    { token: SECRET, user_id: 1, name: 'laptop' },
    { token: 'cd'.repeat(32), user_id: 1, name: 'phone' },
    { token: 'ef'.repeat(32), user_id: 2, name: 'tablet' },
  ]);
  await add('kin_docs', [
    { id: '019a0000-0000-7000-8000-0000000000c1', title: 'x' },
    { id: '019a0000-0000-7000-8000-0000000000c2', title: 'y' },
  ]);
  await add('kin_pages', [
    { id: 1, doc_id: '019a0000-0000-7000-8000-0000000000c1', number: 2 },
    { id: 2, doc_id: '019a0000-0000-7000-8000-0000000000c1', number: 1 },
  ]);

  return { connections, close };
}
