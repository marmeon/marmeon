// The types of pages, locks, streams and signals: what a page gives, and what does not compile.
import type { CursorEncrypter, Decimal, Generated, JsonColumn, Secret, Timestamp } from '../index.ts';
import { sql } from './builder.ts';
import type { QueryRoot } from './database.ts';
import type { LockOptions } from './options.ts';
import { cursorPaginate, paginate } from './pages.ts';
import type { SelectQuery } from './types.ts';

interface DB {
  users: {
    id: Generated<number>;
    name: string;
    password: Secret<string>;
    active: Generated<boolean>;
    price: Decimal | null;
    at: Timestamp;
    data: JsonColumn;
    raw: Uint8Array | null;
  };
  posts: { id: Generated<number>; user_id: number; title: string };
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

declare const db: QueryRoot<DB, DB>;
declare const encrypter: CursorEncrypter;
declare const on: boolean;
const users = db.from('users');
const picked = db
  .from({ u: 'users' })
  .leftJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id))
  .select(({ u, p }) => ({ id: u.id, title: p.title, at: u.at, old: u.id.gt(3) }));

export async function pages() {
  const page = await paginate(picked, { page: 1, perPage: 5 });

  assert<Equal<(typeof page)['data'], { id: number; title: string | null; at: string; old: boolean | null }[]>>();
  await paginate(users, { page: 1 as number, per_page: 25 as 10 | 25 });
  await paginate(users);
  // @ts-expect-error -- it takes the query first, and no database
  await paginate(db, users);
  // @ts-expect-error -- the parsed query of a route without a page
  await paginate(users, { q: 'x' });
  // @ts-expect-error -- not a query yet
  await paginate(db.from({ u: 'users' }));
  // @ts-expect-error -- the page is no text
  await paginate(users, { page: '1' });

  const next = await cursorPaginate(picked, { column: ['at', 'title', 'old'], key: 'id', encrypter });

  assert<Equal<(typeof next)['data'], { id: number; title: string | null; at: string; old: boolean | null }[]>>();
  await cursorPaginate(users, { column: 'price', encrypter });
  // @ts-expect-error -- not selected
  await cursorPaginate(picked, { column: 'name', encrypter });
  // @ts-expect-error -- a secret is no part of the rows
  await cursorPaginate(users, { column: 'password', encrypter });
  // @ts-expect-error -- JSON has no order
  await cursorPaginate(users, { column: 'data', encrypter });
  // @ts-expect-error -- a cursor carries no bytes
  await cursorPaginate(users, { column: 'raw', encrypter });
  // @ts-expect-error -- without what encrypts the cursor
  await cursorPaginate(users, { column: 'at' });
  const more = users.select((u) => ({
    id: u.id,
    password: u.password.reveal(),
    loud: sql<string>`upper(${u.name})`,
    maybe: on ? u.name : undefined,
  }));

  // @ts-expect-error -- what reveal() gave
  await cursorPaginate(more, { column: 'password', encrypter });
  // @ts-expect-error -- nobody knows what the SQL gives
  await cursorPaginate(more, { column: 'loud', encrypter });
  // @ts-expect-error -- it may not be selected
  await cursorPaginate(more, { column: 'maybe', encrypter });
  await cursorPaginate(more, { column: 'id', encrypter });
}

/** A helper that takes any query with an id. */
export const firstPage = (query: SelectQuery<{ id: number }>) => cursorPaginate(query, { column: 'id', encrypter });

/** One that is generic over its row names the key itself: what the row holds is not known where the call stands. */
export const anyPage = <Row extends { id: number }>(query: SelectQuery<Row>) =>
  cursorPaginate(query, { column: 'id', key: 'id', encrypter });
export const without = <Row extends { id: number }>(query: SelectQuery<Row>) =>
  // @ts-expect-error -- the key is not said
  cursorPaginate(query, { column: 'id', encrypter });

declare const loose: QueryRoot<any, any>;
declare const open: SelectQuery<Record<string, unknown>>;

export async function keys() {
  const titles = db.from('posts').select((p) => ({ title: p.title }));

  await cursorPaginate(titles, { column: 'title', key: 'title', encrypter });
  // @ts-expect-error -- the rows have no 'id', so the unique key is named
  await cursorPaginate(titles, { column: 'title', encrypter });
  // Rows nobody knows take any name.
  await cursorPaginate(loose.from('users'), { column: 'whatever', encrypter });
  await cursorPaginate(open, { column: 'whatever', encrypter });
  await cursorPaginate(open, { column: 'whatever', key: 'other', encrypter });

  const mixed = users.select((u) => ({
    id: u.id,
    hashed: u.password.equalsHash('x'),
    // Of another type than the column: of the same one, TypeScript sees the column alone, and the call refuses it.
    either: on ? sql<number>`1` : u.name,
    shown: on ? u.password.reveal() : u.id,
    plain: u.id.gt(1),
  }));

  await cursorPaginate(mixed, { column: 'plain', encrypter });
  // @ts-expect-error -- what equalsHash() gave
  await cursorPaginate(mixed, { column: 'hashed', encrypter });
  // @ts-expect-error -- SQL of the app may be the one that is selected
  await cursorPaginate(mixed, { column: 'either', encrypter });
  // @ts-expect-error -- the revealed value may be the one that is selected
  await cursorPaginate(mixed, { column: 'shown', encrypter });
}

export async function runs(signal: AbortSignal) {
  for await (const row of picked.stream({ signal })) assert<Equal<(typeof row)['title'], string | null>>();
  assert<Equal<Awaited<ReturnType<typeof picked.rows>>, Awaited<ReturnType<(typeof page)['rows']>>>>();
  await users.rows({ signal });
  await db.deleteFrom('posts').all().run({ signal });
  await db.rows(sql<{ n: number }>`select 1 as n`, { signal });
  // @ts-expect-error -- the signal, not what makes it
  await users.rows({ signal: new AbortController() });
  // @ts-expect-error -- no such option
  await users.first({ timeout: 5 });
}

const page = picked.forUpdate();

page.limit(1).rows();
users
  .forShare({ noWait: true })
  .where((u) => u.active)
  .orderBy((u) => u.id);
// @ts-expect-error -- a misspelled option
users.forUpdate({ skiplocked: true });
// @ts-expect-error -- before select() nothing is locked yet
db.from({ u: 'users' }).forUpdate();
// @ts-expect-error -- one or the other
export const both: LockOptions = { skipLocked: true, noWait: true };
