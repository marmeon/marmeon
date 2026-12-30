// The types of a read: what a row holds, and what does not compile.
import { sql, type ColumnType, type Kysely } from 'kysely';
import type { Decimal, Generated, Json, JsonColumn, Secret, Timestamp } from '../index.ts';
import type { Condition, Expr, JsonExpr, Reads, SelectQuery, Revealed, RevealedJson, WithheldColumn } from './types.ts';
interface Users {
  id: Generated<number>;
  name: string;
  email: string | null;
  password: Secret<string>;
  active: Generated<boolean>;
  price: Decimal | null;
  at: Timestamp;
  seen: Timestamp | null;
  data: JsonColumn;
  raw: Uint8Array | null;
}
interface Posts {
  id: Generated<number>;
  user_id: number;
  title: string;
  views: Generated<number>;
}
interface DB {
  users: Users;
  posts: Posts;
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type RowsOf<Q> = Q extends { rows(): Promise<(infer R)[]> } ? R : never;
declare const db: Reads<DB>;
const all = db.from('users');

assert<Equal<RowsOf<typeof all>['price'], string | null>>();
assert<Equal<keyof RowsOf<typeof all>, 'id' | 'name' | 'email' | 'active' | 'price' | 'at' | 'seen' | 'data' | 'raw'>>();
const q = db
  .from({ u: 'users' })
  .leftJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id))
  .where(({ u }) => u.seen.lt(new Date()))
  .select(({ u, p }) => ({ name: u.name, title: p.title, old: u.id.gt(3), at: u.at }));

assert<Equal<RowsOf<typeof q>, { name: string; title: string | null; old: boolean | null; at: string }>>();
type SelOf<Q> = Q extends SelectQuery<any, infer Sel> ? Sel : never;
assert<Equal<keyof SelOf<typeof q>, 'name' | 'title' | 'old' | 'at'>>();
const r = db
  .from({ u: 'users' })
  .rightJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id))
  .select(({ u, p }) => ({ name: u.name, title: p.title }));

assert<Equal<RowsOf<typeof r>, { name: string | null; title: string }>>();
db.from('users')
  .where((u) => u.active)
  .where((u) => u.active.eq(true))
  .where((u) => u.active.eq(u.id.gt(3)))
  .whereIf(undefined as string | undefined, (u, n) => u.name.contains(n))
  .orderBy((u) => u.id, 'desc')
  .limit(1);
const maybe = db.from('users').select((u) => ({ id: u.id, note: Math.random() > 1 ? u.email : undefined }));

assert<Equal<RowsOf<typeof maybe>, { id: number; note?: string | null }>>();
// @ts-expect-error two sources in one from
db.from({ u: 'users', p: 'posts' });
// @ts-expect-error alias taken
db.from({ u: 'users' }).innerJoin({ u: 'posts' }, ({ u }) => u.id.eq(1));
// @ts-expect-error no such table
db.from('user');
// @ts-expect-error no such column
db.from('users').where((u) => u.nope.eq(1));
// @ts-expect-error secret in select
db.from('users').select((u) => ({ p: u.password }));
// @ts-expect-error secret in where
db.from('users').where((u) => u.password.eq('x'));
// @ts-expect-error null
db.from('users').where((u) => u.email.eq(null));
// @ts-expect-error number against text
db.from('users').where((u) => u.name.eq(1));
// @ts-expect-error Date against text
db.from('users').where((u) => u.name.eq(new Date()));
// @ts-expect-error number column against text column
db.from('users').where((u) => u.id.eq(u.name));
// @ts-expect-error Kysely's sql as operand
db.from('users').where((u) => u.name.eq(sql<string>`x`));
// @ts-expect-error Kysely's sql as condition
db.from('users').where(() => sql<boolean>`true`);
// @ts-expect-error a number is no condition
db.from('users').where((u) => u.id);
// @ts-expect-error contains on a number
db.from('users').where((u) => u.id.contains('1'));
// @ts-expect-error a plain value in a selection
db.from('users').select(() => ({ one: 1 }));
// @ts-expect-error no rows() before select() on named sources
db.from({ u: 'users' }).rows();
// @ts-expect-error direction
db.from('users').orderBy((u) => u.id, 'up');
// @ts-expect-error whereIf flag && text
db.from('users').whereIf(Math.random() > 1 && ('x' as false | string), (u, t) => u.name.eq(t));
// @ts-expect-error Kysely's sql as a Condition
sql<boolean>`${1}` satisfies Condition;
declare const kysely: Kysely<DB>;
declare const column: Expr<string>;
// @ts-expect-error a builder expression in Kysely's where()
kysely.selectFrom('users').where(column);
// @ts-expect-error a builder expression as a value of Kysely's values()
kysely.insertInto('posts').values({ user_id: 1, title: column });

interface Things {
  id: Generated<number>;
  kind: 'a' | 'b';
  changed: Generated<Timestamp | null>;
  data: JsonColumn;
  more: JsonColumn | null;
  extra: Generated<JsonColumn>;
  written: ColumnType<never, string, never>;
  password: string;
}
interface More extends DB {
  things: Things;
}
declare const more: Reads<More>;

// A time with a default that can be NULL still takes a Date.
more
  .from('things')
  .where((t) => t.changed.gt(new Date()))
  .where((t) => t.changed.in([new Date(), '2026-10-01T12:00:00Z']))
  .where((t) => t.kind.eq('a'))
  .where((t) => t.id.eq(9007199254740993n))
  .where((t) => t.id.in([1, 9007199254740993n]));
const json = more
  .from('things')
  .where((t) => t.more.isNull())
  .select((t) => ({ data: t.data, more: t.more, extra: t.extra, changed: t.changed }));

assert<Equal<RowsOf<typeof json>, { data: Json; more: Json; extra: Json; changed: string | null }>>();
const full = db
  .from({ u: 'users' })
  .fullJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id))
  .where(({ u }) => u.at.gt(new Date()))
  .select(({ u, p }) => ({ at: u.at, title: p.title }));

assert<Equal<RowsOf<typeof full>, { at: string | null; title: string | null }>>();
const chained = db
  .from({ u: 'users' })
  .leftJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id))
  .rightJoin({ q: 'posts' }, ({ u, q }) => q.user_id.eq(u.id))
  .innerJoin({ r: 'posts' }, ({ q, r }) => r.id.eq(q.id))
  .select(({ u, p, q, r }) => ({ u: u.id, p: p.id, q: q.id, r: r.id }));

assert<Equal<RowsOf<typeof chained>, { u: number | null; p: number | null; q: number; r: number }>>();

// A helper that is generic over the table sees its columns; the row holds only what every table lets be read.
function byId<T extends 'users' | 'things'>(table: T) {
  return more.from(table).where((t) => t.id.eq(1));
}

const either = byId<'users' | 'things'>('users');

assert<Equal<RowsOf<typeof either>, { id: number; data: Json }>>();
function page<Row, Sel>(query: SelectQuery<Row, Sel>): SelectQuery<Row, Sel> {
  return query.limit(10);
}

const paged = page(db.from('posts').select((p) => ({ id: p.id })));

assert<Equal<RowsOf<typeof paged>, { id: number }>>();
declare const users: 'users' | 'posts';
// @ts-expect-error a union of table names
db.from(users);
// @ts-expect-error JSON is not compared
more.from('things').where((t) => t.data.eq('x'));
// @ts-expect-error JSON that can be NULL is not compared
more.from('things').where((t) => t.more.eq('x'));
// @ts-expect-error JSON with a default is not compared
more.from('things').where((t) => t.extra.in(['x']));
// @ts-expect-error JSON is not sorted
more.from('things').orderBy((t) => t.more);
// @ts-expect-error contains on a time
db.from('users').where((u) => u.at.contains('2026'));
// @ts-expect-error contains on a time with a default
more.from('things').where((t) => t.changed.contains('2026'));
// @ts-expect-error a bigint against text
db.from('users').where((u) => u.name.eq(1n));
// @ts-expect-error another word than the column holds
more.from('things').where((t) => t.kind.eq('c'));
// @ts-expect-error a column that is only written
more.from('things').select((t) => ({ written: t.written }));
// @ts-expect-error null in a list
db.from('users').where((u) => u.id.in([1, null]));
// @ts-expect-error undefined in a list
db.from('users').where((u) => u.name.in(['x', undefined]));
// @ts-expect-error undefined
db.from('users').where((u) => u.id.eq(undefined));
// @ts-expect-error a whole table as the selection
db.from('posts').select((p) => p);
// @ts-expect-error a table spread into the selection
db.from('posts').select((p) => ({ ...p }));
// @ts-expect-error a source spread into the selection
db.from({ p: 'posts' }).select(({ p }) => ({ ...p }));
// @ts-expect-error every source as the selection
db.from({ p: 'posts' }).select((sources) => sources);
// @ts-expect-error a query of Kysely as operand
db.from('users').where((u) => u.name.eq(kysely.selectFrom('users').select('name')));
// @ts-expect-error a query of the builder as a value of Kysely's where()
kysely.selectFrom('users').where('name', '=', all);
export async function awaited(): Promise<void> {
  // @ts-expect-error a query is not awaited
  await db.from('users');
  // @ts-expect-error nor before its select()
  await db.from({ u: 'users' });
}

// @ts-expect-error a query is not returned from an async function
export const returned = async () => db.from('users');
// @ts-expect-error a query is no promise
all satisfies PromiseLike<unknown>;
const inner = db
  .from({ u: 'users' })
  .innerJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id))
  .select(({ u, p }) => ({ name: u.name, title: p.title }));

assert<Equal<RowsOf<typeof inner>, { name: string; title: string }>>();
export async function single(): Promise<void> {
  const first = await inner.first();
  const found = await inner.firstOrThrow();

  assert<Equal<typeof first, { name: string; title: string } | undefined>>();
  assert<Equal<typeof found, { name: string; title: string }>>();
}

interface Keys {
  id: Generated<number>;
  token: Secret<string>;
  maybe: Secret<string | null>;
  raw: Secret<Uint8Array>;
  pin: Secret<number>;
  until: Secret<Timestamp | null>;
  blob: Secret<JsonColumn>;
  amount: Secret<Decimal>;
  auto: Generated<Secret<string>>;
  written: ColumnType<never, string, never>;
}
declare const v: Reads<{ keys: Keys; users: Users }>;
const asked = v
  .from('keys')
  .where((t) => t.token.equalsHash('x'))
  .where((t) => t.raw.equalsHash(new Uint8Array(32)))
  .where((t) => t.until.reveal().gt(new Date()))
  .where((t) => t.token.reveal().eq('x'))
  .where((t) => t.blob.reveal().isNull())
  .where((t) => t.auto.equalsHash('x'))
  .where((t) => t.maybe.equalsHash('x'))
  .select((t) => ({
    token: t.token.reveal(),
    maybe: t.maybe.reveal(),
    raw: t.raw.reveal(),
    pin: t.pin.reveal(),
    until: t.until.reveal(),
    blob: t.blob.reveal(),
    amount: t.amount.reveal(),
    ok: t.token.equalsHash('x'),
  }));

assert<
  Equal<
    RowsOf<typeof asked>,
    {
      token: string;
      maybe: string | null;
      raw: Uint8Array;
      pin: number;
      until: string | null;
      blob: Json;
      amount: string;
      ok: boolean;
    }
  >
>();
assert<Equal<SelOf<typeof asked>['blob'], RevealedJson<Json>>>();
assert<Equal<Equal<SelOf<typeof asked>['blob'], JsonExpr<Json>>, false>>();
assert<Equal<SelOf<typeof asked>['token'], Revealed<string>>>();
assert<Equal<SelOf<typeof asked>['until'], Revealed<string | null, Date>>>();
const left = v
  .from({ u: 'users' })
  .leftJoin({ t: 'keys' }, ({ u, t }) => t.id.eq(u.id))
  .select(({ t }) => ({ x: t.token.reveal() }));

assert<Equal<RowsOf<typeof left>, { x: string | null }>>();
assert<Equal<keyof RowsOf<ReturnType<typeof bare>>, 'id'>>();
function bare() {
  return v.from('keys');
}

v.from('keys').where((t) => {
  t.written satisfies WithheldColumn;
  // @ts-expect-error only written: no reveal
  t.written.reveal;
  // @ts-expect-error only written: no hash
  t.written.equalsHash;
  // @ts-expect-error only written: nothing to compare
  t.written.eq;
  // @ts-expect-error a number is no hash
  t.pin.equalsHash(1);
  // @ts-expect-error nor is a text of a number column
  t.pin.equalsHash('x');
  // @ts-expect-error a time is no hash
  t.until.equalsHash('x');
  // @ts-expect-error a decimal is no hash
  t.amount.equalsHash('x');
  // @ts-expect-error JSON is no hash
  t.blob.equalsHash('x');
  // @ts-expect-error bytes for text
  t.token.equalsHash(new Uint8Array(32));
  // @ts-expect-error text for bytes
  t.raw.equalsHash('x');
  // @ts-expect-error null
  t.maybe.equalsHash(null);
  // @ts-expect-error an expression
  t.token.equalsHash(t.token.reveal());
  // @ts-expect-error JSON is not compared
  t.blob.reveal().eq;
  // @ts-expect-error a plain column is not revealed
  t.id.reveal;
  // @ts-expect-error twice
  t.token.reveal().reveal;
  // @ts-expect-error isNull without asking
  t.token.isNull;

  return t.id.eq(1);
});
// @ts-expect-error order by a secret
v.from('keys').orderBy((t) => t.token);
// @ts-expect-error a secret as an operand
v.from({ t: 'keys' }).where(({ t }) => t.token.reveal().eq(t.maybe));
type RO = { [C in keyof Keys]: ColumnType<never, never, never> };
declare const ro: Reads<{ keys: RO }>;
// @ts-expect-error a table that is only read keeps its secrets
ro.from('keys').where((t) => t.token.equalsHash('x'));
ro.from('keys').select((t) => {
  t.token satisfies WithheldColumn;

  return {};
});
// @ts-expect-error order by the answer about a hash
v.from('keys').orderBy((t) => t.token.equalsHash('x'));

// @ts-expect-error order by a secret that was asked for
v.from('keys').orderBy((t) => t.token.reveal());
// @ts-expect-error the same on named sources
v.from({ t: 'keys' }).orderBy(({ t }) => t.until.reveal());
v.from('keys')
  .orderBy((t) => t.id)
  .orderBy((t) => t.id.gt(1), 'desc');
v.from({ t: 'keys' })
  .innerJoin({ u: 'users' }, ({ u, t }) => u.id.eq(t.id))
  .orderBy(({ u }) => u.seen)
  .orderBy(({ u }) => u.active);
// The types do not follow a secret through a comparison: refused when the query runs.
v.from('keys').orderBy((t) => t.token.reveal().lt('T'));

// A JSON column that `JsonTypes` declares as text is read as text, and is still JSON: the database compares and sorts none.
declare module '../types.ts' {
  interface JsonTypes {
    'as_text.s': string;
    'as_text.e': 'a' | 'b';
  }
}
interface Texts {
  id: Generated<number>;
  name: string;
  nick: string | null;
  def: Generated<string>;
  role: 'a' | 'b';
  at: Timestamp;
  ro: ColumnType<string, never, never>;
  hand: ColumnType<string, string | undefined, string>;
  secret: Secret<string>;
  s: JsonColumn<'as_text.s'>;
  e: JsonColumn<'as_text.e'> | null;
  hidden: Secret<JsonColumn<'as_text.s'>>;
}
declare const texts: Reads<{ texts: Texts }>;
const text = texts.from('texts');

// @ts-expect-error JSON declared as text is not compared
text.where((u) => u.s.eq('x'));
// @ts-expect-error nor where it is nullable
text.where((u) => u.e.eq('a'));
// @ts-expect-error nor sorted
text.orderBy((u) => u.s);
// @ts-expect-error nor compared once a secret one is revealed
text.where((u) => u.hidden.reveal().eq('x'));
// @ts-expect-error nor by a hash
text.where((u) => u.hidden.equalsHash('x'));
// @ts-expect-error nor once a query gave it
texts.from({ d: text.select((u) => ({ s: u.s })) }).where(({ d }) => d.s.eq('x'));

text.where((u) => u.name.eq('x'));
text.where((u) => u.nick.eq('x'));
text.where((u) => u.def.eq('x'));
text.where((u) => u.role.eq('a'));
text.where((u) => u.at.gt(new Date()));
text.where((u) => u.ro.eq('x'));
text.where((u) => u.hand.eq('x'));
text.where((u) => u.secret.equalsHash('x'));
texts
  .from({ d: text.select((u) => ({ n: u.name, s: u.s })) })
  .where(({ d }) => d.n.eq('x'))
  .select(({ d }) => ({ s: d.s }));
text.select((u) => ({ s: u.s, e: u.e }));

// In a function that is generic over the table, a column still refuses what it does not take.
<K extends 'users' | 'posts'>(table: K) =>
  // @ts-expect-error text for a number
  db.from(table).where((t) => t.id.eq('x'));
<K extends 'users' | 'posts'>(table: K) =>
  // @ts-expect-error a list of text for a number
  db.from(table).where((t) => t.id.in(['x']));
<K extends 'users'>(table: K) =>
  // @ts-expect-error a number for text
  db.from(table).where((t) => t.name.eq(5));
<K extends 'users'>(table: K) =>
  // @ts-expect-error text for a boolean
  db.from(table).where((t) => t.active.eq('x'));
