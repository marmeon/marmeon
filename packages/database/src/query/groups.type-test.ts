// The types of groups, queries inside a query and SQL of the app: what a row holds, and what does not compile.
import { sql as kyselySql } from 'kysely';
import {
  and,
  coalesce,
  databaseOf,
  exists,
  not,
  or,
  sql,
  type Condition,
  type Expr,
  type SelectQuery,
  type SqlExpr,
} from './index.ts';
import type { Connection, Decimal, Generated, Json, JsonColumn, Secret, Timestamp } from '../index.ts';
interface App {
  users: {
    id: Generated<number>;
    name: string;
    email: string | null;
    password: Secret<string>;
    blob: Secret<JsonColumn>;
    until: Secret<Timestamp | null>;
    at: Timestamp;
    seen: Generated<Timestamp | null>;
    data: JsonColumn;
    more: JsonColumn | null;
    active: Generated<boolean>;
    price: Decimal | null;
  };
  posts: { id: Generated<number>; user_id: number; title: string; views: Generated<number>; score: number | null; at: Timestamp };
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type RowsOf<Q> = Q extends { rows(): Promise<(infer R)[]> } ? R : never;
declare const c: Connection<App>;
const db = databaseOf(c);
const perUser = db
  .from({ p: 'posts' })
  .groupBy(({ p }) => p.user_id)
  .having((_, fn) => fn.count().gt(0))
  .orderBy(({ p }) => p.user_id)
  .orderBy((_, fn) => fn.count(), 'desc')
  .select(({ p }, fn) => ({
    user: p.user_id,
    posts: fn.count(),
    most: fn.max(p.views),
    last: fn.max(p.at),
    score: fn.sum(p.score),
  }));

assert<Equal<RowsOf<typeof perUser>, { user: number; posts: number; most: number; last: string; score: number | null }>>();
const all = db
  .from('posts')
  .select((p, fn) => ({ n: fn.count(), most: fn.max(p.views), sum: fn.sum(p.views), first: fn.min(p.at) }));

assert<Equal<RowsOf<typeof all>, { n: number; most: number | null; sum: number | null; first: string | null }>>();
const money = db.from('users').select((u, fn) => ({ total: fn.sum(u.price) }));

assert<Equal<RowsOf<typeof money>, { total: string | null }>>();
const joined = db
  .from({ u: 'users' })
  .leftJoin({ s: perUser }, ({ u, s }) => s.user.eq(u.id))
  .where(({ s }) => s.last.gt(new Date()))
  .select(({ u, s }) => ({
    name: u.name,
    posts: s.posts,
    zero: coalesce(s.posts, 0),
    last: s.last,
    when: coalesce(s.last, new Date()),
  }));

assert<Equal<RowsOf<typeof joined>, { name: string; posts: number | null; zero: number; last: string | null; when: string }>>();
const whole = db
  .from({ u: db.from('users') })
  .where(({ u }) => u.at.gt(new Date()))
  .select(({ u }) => ({ data: u.data, more: u.more, active: u.active, at: u.at, seen: u.seen }));

assert<Equal<RowsOf<typeof whole>, { data: Json; more: Json; active: boolean; at: string; seen: string | null }>>();
const secret = db.from({
  s: db.from('users').select((u) => ({
    id: u.id,
    p: u.password.reveal(),
    b: u.blob.reveal(),
    t: u.until.reveal(),
    ok: u.password.equalsHash('x'),
  })),
});

secret.select(({ s }) => ({ p: s.p.reveal(), b: s.b.reveal(), ok: s.ok }));
secret.where(({ s }) => s.p.equalsHash('x')).where(({ s }) => s.t.reveal().gt(new Date()));
// @ts-expect-error a secret stays one over a derived table
secret.select(({ s }) => ({ p: s.p }));
// @ts-expect-error JSON is still not compared
db.from({ u: db.from('users') }).where(({ u }) => u.data.eq('x'));
// @ts-expect-error an unknown column of the query
db.from({ s: perUser }).select(({ s }) => ({ x: s.nope }));
db.from({ s: perUser })
  .orderBy(({ s }) => s.posts)
  .select(({ s }) => ({ x: s.user }));
const maybe = db.from({ s: db.from('users').select((u) => ({ id: u.id, n: Math.random() > 1 ? u.name : undefined })) });

// @ts-expect-error a column that may be absent is none
maybe.select(({ s }) => ({ n: s.n }));
const v = db
  .from('posts')
  .select((p, fn) => ({ last: fn.max(p.at) }))
  .asValue();

assert<Equal<typeof v, Expr<string | null, Date>>>();
const n = db
  .from('posts')
  .select((_, fn) => ({ n: fn.count() }))
  .asValue();

assert<Equal<typeof n, Expr<number | null>>>();
const pw = db
  .from('users')
  .select((u) => ({ p: u.password.reveal() }))
  .limit(1)
  .asValue();

// @ts-expect-error a secret is not sorted by
db.from('users').orderBy(() => pw);
const js = db
  .from('users')
  .select((u) => ({ d: u.data }))
  .limit(1)
  .asValue();

// @ts-expect-error JSON is not compared
js.eq('x');
const two = db.from('posts').select((p) => ({ a: p.id, b: p.user_id }));

// @ts-expect-error two columns are no value
two.asValue();
const latest = db.from('posts').select((p) => ({ u: p.user_id }));

db.from('users')
  .where((u) => u.id.in(latest))
  .where((u) => or(u.id.eq(1), not(u.active), and(u.active, u.name.eq('a'))))
  .where((u) =>
    exists(
      db
        .from({ p: 'posts' })
        .where(({ p }) => p.user_id.eq(u.id))
        .select(({ p }) => ({ id: p.id })),
    ),
  )
  .where((u) => u.seen.lt(v))
  .where((u) => u.at.gt(v));
// @ts-expect-error text against numbers
db.from('users').where((u) => u.name.in(latest));
// @ts-expect-error two columns
db.from('users').where((u) => u.id.in(db.from('posts').select((p) => ({ a: p.id, b: p.user_id }))));
// @ts-expect-error every column of a table
db.from('users').where((u) => u.id.in(db.from('posts')));
// @ts-expect-error notIn takes a list
db.from('users').where((u) => u.id.notIn(latest));
// @ts-expect-error no select() yet
exists(db.from({ p: 'posts' }));
// @ts-expect-error a secret in an aggregate
db.from('users').select((u, fn) => ({ x: fn.max(u.password) }));
// @ts-expect-error a revealed one
db.from('users').select((u, fn) => ({ x: fn.max(u.password.reveal()) }));
// @ts-expect-error counted
db.from('users').select((u, fn) => ({ x: fn.count(u.password.reveal()) }));
db.from('users').select((u, fn) => ({ x: fn.count(u.data), y: fn.count(u.active) }));
// @ts-expect-error a boolean has no largest
db.from('users').select((u, fn) => ({ x: fn.max(u.active) }));
// @ts-expect-error JSON neither
db.from('users').select((u, fn) => ({ x: fn.max(u.data) }));
// @ts-expect-error group by a secret
db.from({ u: 'users' }).groupBy(({ u }) => u.password.reveal());
// @ts-expect-error an empty list
db.from({ u: 'users' }).groupBy(() => []);
db.from({ u: 'users' })
  .groupBy(({ u }) => [u.id, u.name])
  .groupBy(({ u }) => u.active);
// @ts-expect-error aggregates are no part of where()
db.from({ u: 'users' }).where(({ u }, fn) => fn.count().gt(u.id));
// @ts-expect-error or() of nothing
or();
const piece = sql<string>`substr(${v}, 1, ${1})`;

assert<Equal<typeof piece, SqlExpr<string>>>();
db.from('users')
  .where((u) => sql<string>`lower(${u.name})`.eq('x'))
  .where((u) => sql<boolean>`${u.id} > ${1}`)
  .orderBy(() => piece);
sql`${null} ${1n} ${new Date()} ${new Uint8Array()} ${true} ${latest} ${piece}`;
// @ts-expect-error called as a function
sql('x');
// @ts-expect-error a secret as a part
db.from('users').where((u) => sql<boolean>`${u.password} = 'x'`);
// @ts-expect-error Kysely's sql as a part
sql`${kyselySql`x`}`;
// @ts-expect-error a list
sql`${[1, 2]}`;
// @ts-expect-error a whole source
db.from('users').where((u) => sql<boolean>`${u}`);
// @ts-expect-error undefined
sql`${undefined}`;
async function statements() {
  const rows = await db.rows(sql<{ id: number }>`select 1 as id`);

  assert<Equal<typeof rows, { id: number }[]>>();
  const first = await db.first(sql<{ id: number }>`select 1 as id`);

  assert<Equal<typeof first, { id: number } | undefined>>();
  const count: number = await db.run(sql`delete from posts`);

  // @ts-expect-error text
  await db.rows('select 1');
  // @ts-expect-error a column
  await db.rows(v);

  return count;
}

void statements;
const ids = (query: SelectQuery<{ id: number }>) => query;

ids(db.from('users'));
ids(db.from('users').select((u) => ({ id: u.id })));
assert<Equal<ReturnType<typeof cc>, Expr<string>>>();
function cc() {
  return coalesce(
    db
      .from('users')
      .select((u) => ({ e: u.email }))
      .limit(1)
      .asValue(),
    'x',
  );
}

const nn = (u: Expr<string | null>, w: Expr<string | null>) => coalesce(u, w);

assert<Equal<ReturnType<typeof nn>, Expr<string | null>>>();
db.from('users').select((u) => ({
  a: coalesce(u.active, false),
  b: coalesce(u.password.reveal(), 'x'),
  c: coalesce(u.seen, u.at),
}));
// @ts-expect-error another type
db.from('users').select((u) => ({ a: coalesce(u.email, 1) }));
// @ts-expect-error null
db.from('users').select((u) => ({ a: coalesce(u.email, null) }));
const con: Condition = sql<boolean>`1 = 1`;

void [con, whole, joined];
// @ts-expect-error two sources
db.from({ a: 'posts' }).innerJoin({ b: latest, c: latest }, ({ a }) => a.id.eq(1));

type Kind = 'a' | 'b';
declare const kinds: Expr<Kind | null>;
declare const maybeKind: Kind | null;
const filled = coalesce(kinds, 'a');
const still = coalesce(kinds, kinds);

assert<Equal<typeof filled, Expr<Kind>>>();
assert<Equal<typeof still, Expr<Kind | null>>>();
// @ts-expect-error null is no fallback
coalesce(kinds, maybeKind);
const guarded = db.from('users').select((u) => ({ x: coalesce(u.email, u.password.reveal()) }));

assert<Equal<RowsOf<typeof guarded>, { x: string }>>();
// @ts-expect-error what coalesce() of a revealed value gives is one
db.from('users').orderBy((u) => coalesce(u.email, u.password.reveal()));
// @ts-expect-error an aggregate of it too
db.from('users').select((u, fn) => ({ x: fn.max(coalesce(u.email, u.password.reveal())) }));
interface Keyed {
  id: number;
}
declare const keyed: SelectQuery<Keyed>;

db.from('users').where((u) => u.id.in(keyed));
void (async () => {
  // @ts-expect-error `T` is one row, not one value
  await db.rows(sql<number>`select 1`);
  // @ts-expect-error neither here
  await db.first(sql<string | null>`select 1`);
  await db.rows(sql`select 1`);
  await db.rows(sql<any>`select 1`);
  await db.first(sql<{ a: number } | { b: number }>`select 1`);
});
// @ts-expect-error undefined is no column
db.from('users').select((u, fn) => ({ x: fn.count(undefined) }));
const grouped = db.from({ u: 'users' }).groupBy(({ u }) => u.id);
const open = db.from({ u: 'users' });
let more = open;

more = more.groupBy(({ u }) => u.id);
void [grouped, more];
type Open = typeof open;
type Grouped = typeof grouped;
const takes = (query: Grouped) => query;

// @ts-expect-error an ungrouped query gives no groups, and its aggregates can be null
takes(open as Open);
// @ts-expect-error a time has no sum
db.from('users').select((u, fn) => ({ x: fn.sum(u.at) }));
// @ts-expect-error nor a time that a query gave
db.from({ q: db.from('users') }).select(({ q }, fn) => ({ x: fn.sum(q.at) }));
db.from('users').select((u, fn) => ({ x: fn.sum(u.price), y: fn.sum(u.id) }));
const absent = db.from('users').select((u) => ({ n: Math.random() > 1 ? u.name : undefined }));

// @ts-expect-error the one column may be absent
absent.asValue();

// @ts-expect-error the least of a revealed value
db.from('users').select((u, fn) => ({ x: fn.min(u.password.reveal()) }));
// @ts-expect-error the sum of one
db.from('users').select((u, fn) => ({ x: fn.sum(u.password.reveal()) }));
// @ts-expect-error every column of a table is no value
db.from('posts').limit(1).asValue();

// Generic helpers: the row type is not known where the statement is run.
async function helpers<T extends object, R extends Record<string, unknown>, S extends { id: number }>(statement: SqlExpr<T>) {
  const rows = await db.rows(statement);
  const _first: T | undefined = await db.first(statement);

  assert<Equal<typeof rows, T[]>>();
  await db.rows(sql<R>`select 1`);
  await db.first(sql<R>`select 1`);
  await db.rows(sql<S>`select 1`);
  await db.first(sql<S>`select 1`);
}

async function loose() {
  const unknown = await db.rows(sql`select 1`);
  const any = await db.rows(sql<any>`select 1`);

  assert<Equal<typeof unknown, unknown[]>>();
  assert<Equal<typeof any, any[]>>();
}

void [helpers, loose];
declare const anything: any;
// Nothing says what `any` holds: the result is not taken for a revealed value.
db.from('users').orderBy((u) => coalesce(u.email, anything));
// @ts-expect-error: one of the two fallbacks is a secret, and an order would tell it.
db.from('users').orderBy((u) => coalesce(u.email, Math.random() > 0.5 ? u.password.reveal() : 'x'));
const fromAny = db.from('users').select((u) => ({ x: coalesce(u.email, anything) }));

assert<Equal<RowsOf<typeof fromAny>, { x: string }>>();
declare const untypedQuery: SelectQuery<any, any>;

untypedQuery.asValue();
