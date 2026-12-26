// The types of queries put together: what a row holds, what the other query may be, and what the whole still takes.
import type { Connection, Decimal, Generated, JsonColumn, Secret, Timestamp } from '../index.ts';
import {
  constant,
  coalesce,
  cursorPaginate,
  databaseOf,
  exists,
  many,
  sql,
  type Combined,
  type CursorEncrypter,
  type Selected,
  type SelectQuery,
} from './index.ts';

interface App {
  users: {
    id: Generated<number>;
    name: string;
    email: string | null;
    password: Secret<string>;
    at: Timestamp;
    data: JsonColumn;
    active: Generated<boolean>;
    price: Decimal | null;
  };
  posts: { id: Generated<number>; user_id: number; title: string; views: number; score: number | null; at: Timestamp };
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type RowsOf<Q> = Q extends { rows(): Promise<(infer R)[]> } ? R : never;
declare const c: Connection<App>;
declare const encrypter: CursorEncrypter;
const db = databaseOf(c);

// Two queries of one shape give one row type, in any order of the names, and a `null` of either is a `null` of the whole.
const names = db.from('users').select((u) => ({ id: u.id, text: u.name, at: u.at }));
const both = names
  .union((db) =>
    db
      .from({ p: 'posts' })
      .innerJoin({ u: 'users' }, ({ p, u }) => u.id.eq(p.user_id))
      .select(({ p }) => ({ text: p.title, at: p.at, id: p.id })),
  )
  .orderBy((r) => r.at, 'desc', { nulls: 'last' })
  .orderBy((r) => r.id)
  .limit(20)
  .offset(1);

assert<Equal<RowsOf<typeof both>, { id: number; text: string; at: string }>>();
const maybe = db.from('users').select((u) => ({ x: u.name }));
const emails = db.from('users').select((u) => ({ x: u.email }));

assert<Equal<RowsOf<ReturnType<typeof withNull>>, { x: string | null }>>();
function withNull() {
  return maybe.union(() => emails);
}

const kept = maybe.except(() => emails);
const inBoth = emails.intersect(() => maybe);

assert<Equal<RowsOf<typeof kept>, { x: string }>>();
assert<Equal<RowsOf<typeof inBoth>, { x: string | null }>>();
// A table without a select(), and a boolean beside a condition.
db.from('posts')
  .union((db) => db.from('posts'))
  .rows();
db.from('users')
  .unionAll((db) => db.from('users'))
  .rows();
// @ts-expect-error -- one of its columns holds JSON
db.from('users').union((db) => db.from('users'));
db.from('users')
  .select((u) => ({ on: u.active }))
  .unionAll((db) => db.from('posts').select((p) => ({ on: p.views.gt(3) })));

// `kind` tells the rows apart.
const feed = db
  .from('users')
  .select((u) => ({ kind: constant('user'), id: u.id, email: u.email, views: constant(null), at: u.at }))
  .unionAll((db) =>
    db.from('posts').select((p) => ({ kind: constant('post'), id: p.id, email: constant(null), views: p.views, at: p.at })),
  );

export async function narrows() {
  for (const row of await feed.rows())
    if (row.kind === 'post') assert<Equal<typeof row.views, number>>();
    else assert<Equal<typeof row.views, null>>();
}

// As a source, a value, in a list, and in a page; a time is still compared with a `Date`.
const outer = db
  .from({ f: feed })
  .innerJoin({ u: 'users' }, ({ f, u }) => u.id.eq(f.id))
  .where(({ f }) => f.kind.eq('post'))
  .where(({ f }) => f.at.gt(new Date()))
  .select(({ f, u }) => ({ kind: f.kind, views: f.views, name: u.name, more: many(both) }));

assert<
  Equal<
    RowsOf<typeof outer>,
    { kind: 'user' | 'post'; views: number | null; name: string; more: { id: number; text: string; at: string }[] }
  >
>();
const ids = db
  .from('users')
  .select((u) => ({ id: u.id }))
  .except((db) => db.from('posts').select((p) => ({ id: p.user_id })));

db.from('users')
  .where((u) => u.id.in(ids))
  .where(() => exists(both))
  .select(() => ({ first: ids.limit(1).asValue() }));
void cursorPaginate(feed, { column: ['at', 'kind'], encrypter });

// Every one is a SelectQuery, so a helper takes it, and one of two is told by a condition.
const helper = (query: SelectQuery<{ id: number }>): SelectQuery<{ id: number }> => query;

helper(ids);
declare const wide: boolean;
const either = wide ? names.union(() => names) : names;

either.limit(1).rows();
const chained: Selected<App, { x: string }> = maybe.union(() => maybe);
const combined: Combined<App, { x: string }> = maybe.union(() => maybe);

void [chained, combined];

// What a constant() is.
const values = db.from('users').select(() => ({
  a: constant('a'),
  b: constant(1),
  c: constant(true),
  d: constant(null),
  e: constant(new Date()),
  f: constant('' as string),
}));

assert<Equal<RowsOf<typeof values>, { a: 'a'; b: 1; c: true; d: null; e: string; f: string }>>();
db.from('users').where((u) => u.name.eq(constant('ada')));
db.from({ v: values }).where(({ v }) => v.e.lt(new Date()));

// @ts-expect-error -- a column is missing
names.union((db) => db.from('posts').select((p) => ({ id: p.id, text: p.title })));
// @ts-expect-error -- one too many
names.union((db) => db.from('posts').select((p) => ({ id: p.id, text: p.title, at: p.at, more: p.views })));
// @ts-expect-error -- another name
names.union((db) => db.from('posts').select((p) => ({ id: p.id, title: p.title, at: p.at })));
// @ts-expect-error -- a number for a text
names.union((db) => db.from('posts').select((p) => ({ id: p.id, text: p.views, at: p.at })));
// @ts-expect-error -- a column that may be absent
names.union((db) => db.from('posts').select((p) => ({ id: p.id, text: wide ? p.title : undefined, at: p.at })));
// @ts-expect-error -- a query before its select()
names.union((db) => db.from({ p: 'posts' }));
// @ts-expect-error -- rows, not a query
names.union(() => names.rows());
// @ts-expect-error -- the query itself
names.union(names);
// @ts-expect-error -- it only reads
names.union((db) => db.deleteFrom('users'));
const nested = db.from('users').select(() => ({ x: many(both) }));

// @ts-expect-error -- rows inside a row
nested.unionAll(() => nested);

const secret = db.from('users').select((u) => ({ x: u.password.reveal() }));

// @ts-expect-error -- a secret is compared by none but unionAll()
maybe.union(() => secret);
// @ts-expect-error -- nor on the other side
secret.intersect(() => maybe);
const answer = db.from('users').select((u) => ({ x: u.password.equalsHash('') }));

// @ts-expect-error -- nor what tells about one
answer.except((db) => db.from('users').select((u) => ({ x: u.active })));
const all = maybe.unionAll(() => secret);

// @ts-expect-error -- nor later in the chain
all.union(() => maybe);
// @ts-expect-error -- nor sorted by
all.orderBy((r) => r.x);
// @ts-expect-error -- and asked for again outside
db.from({ q: all }).select(({ q }) => ({ x: q.x }));
db.from({ q: all }).select(({ q }) => ({ x: q.x.reveal() }));
const docs = db.from('users').select((u) => ({ x: u.data }));

docs.unionAll(() => docs);
// @ts-expect-error -- JSON is not compared
docs.union(() => docs);

// @ts-expect-error -- no condition on the whole
both.where(() => names);
// @ts-expect-error -- not a selected name
both.orderBy((r) => r.title);
// @ts-expect-error -- each row is there once
both.distinct();
// @ts-expect-error -- no lock on the rows of several queries
both.forUpdate();
// @ts-expect-error -- nor this one
both.forShare();
// @ts-expect-error -- a bigint is no value of a row
constant(1n);
// @ts-expect-error -- nothing to select
constant(undefined);
// SQL of the app beside another column is refused when the query runs: to the types it is what it was said to be.
maybe.union((db) => db.from('users').select(() => ({ x: sql<string>`'a'` })));

// A text of one's own beside a column of text is any text: the database may write its value anew, as a decimal or a time.
const priced = db.from('users').select((u) => ({ x: u.price }));
const own = db.from('users').select(() => ({ x: constant('12.5') }));

export async function widens() {
  const [first] = await own.union(() => priced).rows();
  const [second] = await own.intersect(() => priced).rows();
  const [third] = await own.except(() => priced).rows();
  const [fourth] = await priced.unionAll(() => own).rows();

  assert<Equal<NonNullable<typeof first>['x'], string | null>>();
  assert<Equal<NonNullable<typeof second>['x'], string>>();
  assert<Equal<NonNullable<typeof third>['x'], string>>();
  assert<Equal<NonNullable<typeof fourth>['x'], string | null>>();
  const [kinds] = await own.unionAll(() => db.from('posts').select(() => ({ x: constant('post') }))).rows();

  assert<Equal<NonNullable<typeof kinds>['x'], '12.5' | 'post'>>();
}

// A constant() of null, or of what may be it, is selected and tested for NULL, and nothing else.
declare const either_: string | null;
const none = constant(null);
const perhaps = constant(either_);

none.isNull();
perhaps.isNotNull();
db.from('users').select(() => ({ a: none, b: perhaps }));
// @ts-expect-error -- not an operand
db.from('users').where((u) => u.name.eq(none));
// @ts-expect-error -- nor one that may be NULL
db.from('users').where((u) => u.name.eq(perhaps));
// @ts-expect-error -- nor compared itself
none.eq('a');
// @ts-expect-error -- no argument of an aggregate
db.from({ u: 'users' }).select((_, fn) => ({ x: fn.max(perhaps) }));
// @ts-expect-error -- no condition
db.from('users').where(() => none);
// @ts-expect-error -- no fallback
db.from('users').select((u) => ({ x: coalesce(u.name, perhaps) }));
// @ts-expect-error -- nothing to put a value in the place of
db.from('users').select(() => ({ x: coalesce(none, 'a') }));
// @ts-expect-error -- no order
db.from('users').orderBy(() => none);
const nulls = db.from('users').select((u) => ({ id: u.id, x: constant(null) }));
const empty = nulls.unionAll(() => nulls);

// @ts-expect-error -- no order by a column that only constant(null) fills
empty.orderBy((r) => r.x);
// @ts-expect-error -- and no cursor
void cursorPaginate(empty, { column: 'x', encrypter });
// @ts-expect-error -- nor compared where the whole is read
db.from({ q: empty }).where(({ q }) => q.x.eq(1));
db.from({ q: empty }).where(({ q }) => q.x.isNull());
const nothing = db
  .from('users')
  .select(() => ({ x: constant(null) }))
  .limit(1)
  .asValue();

// @ts-expect-error -- nor as a value of another query
db.from('users').where((u) => u.name.eq(nothing));
const filled = nulls.unionAll(() => db.from('users').select((u) => ({ id: u.id, x: u.name })));

filled.orderBy((r) => r.x);
void cursorPaginate(filled, { column: 'id', encrypter });

// JSON is put together with JSON only, or with constant(null).
const json = db.from('users').select((u) => ({ x: u.data }));
const texts = db.from('users').select((u) => ({ x: u.name }));

json.unionAll(() => db.from('users').select(() => ({ x: constant(null) })));
// @ts-expect-error -- JSON beside text
json.unionAll(() => texts);
// @ts-expect-error -- text beside JSON
texts.unionAll(() => json);
// @ts-expect-error -- a constant() that may be text, beside JSON
json.unionAll(() => db.from('users').select(() => ({ x: constant(either_) })));

// The list of in() is no way around it.
const onlyNull = db.from('users').select(() => ({ x: constant(null) }));

// @ts-expect-error -- a list of constant(null) alone
db.from('users').where((u) => u.name.in(onlyNull));
// @ts-expect-error -- also put together
db.from('users').where((u) => u.name.in(onlyNull.union(() => onlyNull)));
// @ts-expect-error -- and read through from()
db.from('users').where((u) => u.name.in(db.from({ q: onlyNull }).select(({ q }) => ({ x: q.x }))));
db.from('users').where((u) => u.name.in(onlyNull.unionAll((db) => db.from('users').select((v) => ({ x: v.name })))));

// A column that one of the queries selects with reveal() or sql is no column of a cursor.
const shown = db.from('users').select((u) => ({ id: u.id, x: u.name }));
const revealing = shown.unionAll((db) => db.from('users').select((u) => ({ id: u.id, x: u.password.reveal() })));
const writing = shown.unionAll((db) => db.from('users').select((u) => ({ id: u.id, x: sql<string>`'a'` })));

void cursorPaginate(revealing, { column: 'id', encrypter });
void cursorPaginate(writing, { column: 'id', encrypter });
// @ts-expect-error -- what reveal() gave in one of them
void cursorPaginate(revealing, { column: 'x', encrypter });
// @ts-expect-error -- sql in one of them
void cursorPaginate(writing, { column: 'x', encrypter });

// A query that is put together only sometimes is read like a table either way.
const sometimes = wide ? maybe.unionAll(() => emails) : maybe;
const picked = db.from({ q: sometimes }).select(({ q }) => ({ x: q.x }));

export async function reads() {
  const [first] = await picked.rows();

  assert<Equal<NonNullable<typeof first>['x'], string | null>>();
}

// A table the module does not see, inside a callback.
declare const narrow: Connection<Pick<App, 'posts'>>;
const seen = databaseOf(narrow)
  .from('posts')
  .select((p) => ({ id: p.id, text: p.title }));

seen.union((db) => db.from('posts').select((p) => ({ id: p.id, text: p.title })));
// @ts-expect-error -- no such table for this module
seen.union((db) => db.from('users').select((u) => ({ id: u.id, text: u.name })));
// @ts-expect-error -- text beside a boolean
texts.union((db) => db.from('users').select((u) => ({ x: u.active })));
// @ts-expect-error -- an unrevealed secret in the other query
texts.unionAll((db) => db.from('users').select((u) => ({ x: u.password })));
const chosen = wide ? names.union(() => names) : names;
const read = db.from({ c: chosen }).select(({ c }) => ({ id: c.id, text: c.text }));

assert<Equal<RowsOf<typeof read>, { id: number; text: string }>>();
db.from('users').where((u) =>
  u.name.eq(
    texts
      .union(() => texts)
      .limit(1)
      .asValue(),
  ),
);

// A callback that gives one of two queries: one with another type under a name is refused. One with a column more is not, to the types,
// and is refused when it runs.
names.union((db) =>
  // @ts-expect-error -- a number for a text in one of them
  wide
    ? db.from('posts').select((p) => ({ id: p.id, text: p.title, at: p.at }))
    : db.from('posts').select((p) => ({ id: p.id, text: p.views, at: p.at })),
);
