// The types of queries with a name: what their rows hold, which names there are, and what a recursion takes.
import type { Connection, Decimal, Generated, JsonColumn, ModuleTables, Secret, Timestamp } from '../index.ts';
import type { KinTables } from './__fixtures__/kin.ts';
import {
  all,
  coalesce,
  constant,
  countOf,
  databaseOf,
  exists,
  has,
  many,
  related,
  sql,
  type Database,
  type Reads,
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
  posts: {
    id: Generated<number>;
    user_id: number;
    parent_id: number | null;
    title: string;
    score: number | null;
    raw: Uint8Array;
  };
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type RowsOf<Q> = Q extends { rows(): Promise<(infer R)[]> } ? R : never;
declare const c: Connection<App>;
const db = databaseOf(c);

// A column stays what it is: a time compares with a Date, NULL stays, and the query is a table for joins.
const recent = db.cte('recent', (db) =>
  db
    .from({ p: 'posts' })
    .innerJoin({ u: 'users' }, ({ p, u }) => u.id.eq(p.user_id))
    .groupBy(({ u }) => [u.id, u.at])
    .select(({ u, p }, fn) => ({ id: u.id, at: u.at, posts: fn.count(), best: fn.max(p.score) })),
);
const joined = recent
  .from({ u: 'users' })
  .leftJoin({ r: 'recent' }, ({ u, r }) => r.id.eq(u.id))
  .where(({ r }) => r.at.gt(new Date()))
  .select(({ u, r }) => ({ name: u.name, at: r.at, posts: r.posts, best: r.best }));

assert<Equal<RowsOf<typeof joined>, { name: string; at: string | null; posts: number | null; best: number | null }>>();
const plain = recent.from('recent').where((r) => r.posts.gt(1));

assert<Equal<RowsOf<typeof plain>, { id: number; at: string; posts: number; best: number | null }>>();
// A second one reads the first, by both ways to name it, and a query with one is a query like any other.
const chained = recent
  .cte('some', (db) => db.from('recent').select((r) => ({ id: r.id })))
  .cte('both', (db) => db.from('some').union((db) => db.from({ r: 'recent' }).select(({ r }) => ({ id: r.id }))));
const inside = db
  .from('users')
  .where((u) => u.id.in(chained.from('both')))
  .where((u) => exists(chained.from('some').where((s) => s.id.eq(u.id))))
  .select((u) => ({ id: u.id, list: many(chained.from('recent').where((r) => r.id.eq(u.id))) }));

assert<Equal<RowsOf<typeof inside>, { id: number; list: { id: number; at: string; posts: number; best: number | null }[] }>>();
// Without select(), and by all(): every column that is no secret.
const users = db.cte('people', (db) => db.from('users')).from('people');

assert<Equal<keyof RowsOf<typeof users>, 'id' | 'name' | 'email' | 'at' | 'data' | 'active' | 'price'>>();
const every = db
  .cte('people', (db) => db.from('users'))
  .from({ p: 'people' })
  .select(({ p }) => all(p, { except: ['data', 'at', 'active', 'price'] }));

assert<Equal<RowsOf<typeof every>, { id: number; name: string; email: string | null }>>();

// A secret that was asked for is one again.
const kept = db.cte('kept', (db) => db.from('users').select((u) => ({ id: u.id, password: u.password.reveal() })));
const asked = kept.from('kept').select((k) => ({ p: k.password.reveal() }));
const left = kept.from('kept');

assert<Equal<RowsOf<typeof asked>, { p: string }>>();
assert<Equal<RowsOf<typeof left>, { id: number }>>();
// @ts-expect-error -- it is secret again
kept.from('kept').select((k) => ({ p: k.password }));

// The name.
// @ts-expect-error -- a table has it
db.cte('users', (db) => db.from('posts'));
// @ts-expect-error -- an earlier query has it
recent.cte('recent', (db) => db.from('posts'));
// @ts-expect-error -- a table has it
recent.recursiveCte('posts', { start: (db) => db.from('recent'), next: (db) => db.from('recent') });
declare const name: string;
declare const either: 'a' | 'b';

// @ts-expect-error -- nobody knows which name it is
db.cte(name, (db) => db.from('posts'));
// @ts-expect-error -- one of two
db.cte(either, (db) => db.from('posts'));
// @ts-expect-error -- there is no such query
recent.from('other');
// @ts-expect-error -- a later one is not seen
db.cte('first', (db) => db.from('second')).cte('second', (db) => db.from('posts'));
// @ts-expect-error -- it does not select that
recent.from('recent').where((r) => r.name.eq(''));
// @ts-expect-error -- only reads
recent.insertInto('posts');
// @ts-expect-error -- and no statement of its own
recent.rows(sql`select 1`);
// @ts-expect-error -- a query, and not its rows
db.cte('x', (db) => db.from('posts').rows());
// @ts-expect-error -- without select() a query with an alias is none yet
db.cte('x', (db) => db.from({ p: 'posts' }));

// A tree: `next` has to fit `start`.
const step = (db: Reads<Pick<App, 'posts'> & { tree: { id: number; parent_id: number | null } }>) =>
  db
    .from({ t: 'tree' })
    .innerJoin({ p: 'posts' }, ({ t, p }) => p.parent_id.eq(t.id))
    .select(({ p }) => ({ id: p.id, parent_id: p.parent_id }));
const start = (db: Pick<typeof db_, 'from'>) => db.from('posts').select((p) => ({ id: p.id, parent_id: p.parent_id }));

declare const db_: Reads<App>;
const tree = db
  .recursiveCte('tree', {
    start,
    next: (db) =>
      db
        .from({ t: 'tree' })
        .innerJoin({ p: 'posts' }, ({ t, p }) => p.parent_id.eq(t.id))
        .select(({ p }) => ({ parent_id: p.parent_id, id: p.id })),
  })
  .from('tree');

void step;
assert<Equal<RowsOf<typeof tree>, { id: number; parent_id: number | null }>>();
// @ts-expect-error -- there is no depth without maxDepth
tree.where((t) => t.depth.gt(1));
const deep = db
  .recursiveCte('tree', {
    start: (db) => db.from('posts').select((p) => ({ id: p.id, path: p.title, kind: constant('post'), up: constant(null) })),
    next: (db) =>
      db
        .from({ t: 'tree' })
        .innerJoin({ p: 'posts' }, ({ t, p }) => p.parent_id.eq(t.id))
        .where(({ t }) => t.depth.lt(3))
        .select(({ t, p }) => ({ id: p.id, path: sql<string>`${t.path} || ${p.title}`, kind: constant('comment'), up: t.id })),
    maxDepth: 5,
  })
  .from('tree');

// What `constant()` says in `start` is one of many texts, and a column of NULL alone holds what `next` gives.
assert<Equal<RowsOf<typeof deep>, { id: number; path: string; kind: string; up: number | null; depth: number }>>();

const ids = (db: Reads<App>) => db.from('posts').select((p) => ({ id: p.id }));
const below = <T extends { tree: { id: number } } & App>(db: Reads<T>) => db;

void below;
db.recursiveCte('tree', {
  start: ids,
  // @ts-expect-error -- it selects a column that start does not
  next: (db) => db.from('tree').select((t) => ({ id: t.id, more: t.id })),
});
db.recursiveCte('tree', {
  start: (db) => db.from('posts').select((p) => ({ id: p.id, title: p.title })),
  // @ts-expect-error -- it leaves one out
  next: (db) => db.from('tree').select((t) => ({ id: t.id })),
});
db.recursiveCte('tree', {
  start: ids,
  next: (db) =>
    // @ts-expect-error -- another type
    db
      .from({ t: 'tree' })
      .innerJoin({ p: 'posts' }, ({ t, p }) => p.id.eq(t.id))
      .select(({ p }) => ({ id: p.title })),
});
db.recursiveCte('tree', {
  start: ids,
  next: (db) =>
    // @ts-expect-error -- never NULL in start
    db
      .from({ t: 'tree' })
      .innerJoin({ p: 'posts' }, ({ t, p }) => p.id.eq(t.id))
      .select(({ p }) => ({ id: p.parent_id })),
});
db.recursiveCte('tree', {
  // @ts-expect-error -- maxDepth adds it
  start: (db) => db.from('posts').select((p) => ({ id: p.id, depth: p.id })),
  next: (db) => db.from('tree').select((t) => ({ id: t.id, depth: t.id })),
  maxDepth: 3,
});
db.recursiveCte('tree', {
  // @ts-expect-error -- start does not see it
  start: (db) => db.from('tree'),
  next: (db) => db.from('tree'),
});
db.recursiveCte('tree', {
  // @ts-expect-error -- never a secret
  start: (db) => db.from('users').select((u) => ({ id: u.id, p: u.password.reveal() })),
  next: ids as never,
});
db.recursiveCte('tree', {
  start: (db) => db.from('users').select((u) => ({ id: u.id, p: u.name })),
  // @ts-expect-error -- in next neither
  next: (db) => db.from('users').select((u) => ({ id: u.id, p: u.password.reveal() })),
});
db.recursiveCte('tree', {
  // @ts-expect-error -- no JSON
  start: (db) => db.from('users').select((u) => ({ id: u.id, data: u.data })),
  next: ids as never,
});
db.recursiveCte('tree', {
  // @ts-expect-error -- no bytes
  start: (db) => db.from('posts').select((p) => ({ id: p.id, raw: p.raw })),
  next: ids as never,
});
db.recursiveCte('tree', {
  // @ts-expect-error -- no rows of another query
  start: (db) => db.from('posts').select((p) => ({ id: p.id, list: many(ids(db)) })),
  next: ids as never,
});
declare const most: number | undefined;

db.recursiveCte('tree', {
  start: ids,
  next: (db) => db.from('tree').select((t) => ({ id: t.id })),
  // @ts-expect-error -- whether there is a depth has to be known
  maxDepth: most,
});
declare const options: { maxDepth?: number };

// @ts-expect-error -- nor from options that may have none
db.recursiveCte('tree', { start: ids, next: (db) => db.from('tree').select((t) => ({ id: t.id })), ...options });
declare const limit: number;
const limited = db
  .recursiveCte('tree', { start: ids, next: (db) => db.from('tree').select((t) => ({ id: t.id })), maxDepth: limit })
  .from('tree');

assert<Equal<RowsOf<typeof limited>, { id: number; depth: number }>>();
// NULL in start is one that next may give, and a number of its own is any number.
db.recursiveCte('tree', {
  start: (db) => db.from('posts').select((p) => ({ id: p.id, up: p.parent_id, n: constant(0), on: constant(true) })),
  next: (db) =>
    db
      .from({ t: 'tree' })
      .innerJoin({ p: 'posts' }, ({ t, p }) => p.parent_id.eq(t.id))
      .select(({ t, p }) => ({ id: p.id, up: p.parent_id, n: coalesce(p.score, t.n), on: constant(false) })),
})
  .from('tree')
  .where((t) => t.n.gt(3));

// A function for any database that has the table.
function oldest(db: Reads<App>): SelectQuery<{ id: number }> {
  return db.cte('mine', (db) => db.from('users').select((u) => ({ id: u.id }))).from('mine');
}

const helped = db.from({ o: oldest(db) }).select(({ o }) => ({ id: o.id }));

assert<Equal<RowsOf<typeof helped>, { id: number }>>();
// The app's own database, and that of a module.
declare const mine: Database;

void mine.cte('n', (db) => db.from('users' as never)).from('n');

// Two columns that are only NULL in `start`, handed on crosswise: the second holds what the first got.
const crosswise = db
  .recursiveCte('tree', {
    start: (db) => db.from('posts').select((p) => ({ id: p.id, parent: constant(null), grand: constant(null) })),
    next: (db) =>
      db
        .from({ t: 'tree' })
        .innerJoin({ p: 'posts' }, ({ t, p }) => p.parent_id.eq(t.id))
        .select(({ t, p }) => ({ id: p.id, parent: t.id, grand: t.parent })),
  })
  .from('tree');

assert<Equal<RowsOf<typeof crosswise>, { id: number; parent: number | null; grand: number | null }>>();
// A NULL that is named a type in `start` is still only NULL there: what hands it on holds what `next` puts in.
const named = db
  .recursiveCte('tree', {
    start: (db) => db.from('posts').select((p) => ({ id: p.id, a: constant(null as string | null), b: constant(null) })),
    next: (db) =>
      db
        .from({ t: 'tree' })
        .innerJoin({ p: 'posts' }, ({ t, p }) => p.parent_id.eq(t.id))
        .select(({ t, p }) => ({ id: p.id, a: p.id, b: t.a })),
  })
  .from('tree');

assert<Equal<RowsOf<typeof named>, { id: number; a: string | number | null; b: string | number | null }>>();
// One that hands on only itself stays NULL.
const still = db
  .recursiveCte('tree', {
    start: (db) => db.from('posts').select((p) => ({ id: p.id, none: constant(null) })),
    next: (db) =>
      db
        .from({ t: 'tree' })
        .innerJoin({ p: 'posts' }, ({ t, p }) => p.parent_id.eq(t.id))
        .select(({ t, p }) => ({ id: p.id, none: t.none })),
  })
  .from('tree');

assert<Equal<RowsOf<typeof still>, { id: number; none: null }>>();

declare const anything: any;

// @ts-expect-error -- whether there is a depth has to be known, also of a value of no type
db.recursiveCte('tree', {
  start: ids,
  next: (db) => db.from('tree').select((t) => ({ id: t.id })),
  maxDepth: anything,
});
db.recursiveCte('tree', {
  start: ids,
  next: (db) => db.from('tree').select((t) => ({ id: t.id })),
  // @ts-expect-error -- it is maxDepth
  maxdepth: 3,
});

// What a database does not see is no table for a query with a name, and for start.
declare const narrow: Reads<Pick<App, 'posts'>>;

// @ts-expect-error -- it does not see users
narrow.cte('x', (db) => db.from('users')).from('x');
narrow.recursiveCte('tree', {
  // @ts-expect-error -- nor does start
  start: (db) => db.from('users').select((u) => ({ id: u.id })),
  next: ids as never,
});
db.recursiveCte('tree', {
  // @ts-expect-error -- a column that may be absent is none
  start: (db) => db.from('posts').select((p) => ({ id: p.id, title: Math.random() > 0.5 ? p.title : undefined })),
  next: ids as never,
});

// A time of a tree is one, and compares with a Date.
db.recursiveCte('tree', {
  start: (db) => db.from('users').select((u) => ({ id: u.id, at: u.at })),
  next: (db) =>
    db
      .from({ t: 'tree' })
      .innerJoin({ u: 'users' }, ({ t, u }) => u.id.eq(t.id))
      .select(({ u }) => ({ id: u.id, at: u.at })),
})
  .from('tree')
  .where((t) => t.at.gt(new Date()));

// A query with a name has no relations, also where a table has its name and relations.
declare const kin: Connection<KinTables>;
const related_ = databaseOf(kin);

related_
  .cte('mine', (db) => db.from('kin_groups'))
  .from({ g: 'kin_groups' })
  .select(({ g }) => ({ notes: related(g, 'notes'), many: countOf(g, 'notes') }));
const kept_ = related_.cte('mine', (db) => db.from('kin_groups'));

// @ts-expect-error -- it is a query
kept_.from('mine').select((g) => ({ x: related(g, 'notes') }));

// A module: a query called like a table it does not see opens no relation to it.
interface Owners {
  kin_groups: 'a';
  kin_notes: 'a';
  twin_users: 'b';
  kin_members: 'b';
}
const module = databaseOf<ModuleTables<KinTables, Owners, {}, 'a'>>(kin as never);
const shadowed = module.cte('twin_users', (db) => db.from('kin_groups')).cte('kin_members', (db) => db.from('kin_groups'));

shadowed.from({ g: 'kin_groups' }).select(({ g }) => ({ notes: related(g, 'notes'), n: countOf(g, 'notes') }));
// @ts-expect-error -- the table of another module
shadowed.from({ g: 'kin_groups' }).select(({ g }) => ({ lead: related(g, 'lead') }));
// @ts-expect-error -- the table of another module
shadowed.from({ g: 'kin_groups' }).where(({ g }) => has(g, 'lead'));
// @ts-expect-error -- the table between is not seen
shadowed.from({ g: 'kin_groups' }).select(({ g }) => ({ users: related(g, 'twin_users') }));
// @ts-expect-error -- the table between is not seen
shadowed.from({ g: 'kin_groups' }).select(({ g }) => ({ users: countOf(g, 'twin_users') }));
// Under its name it is the query, and not the table of the module: no relations.
const renamed = module.cte('kin_members', (db) => db.from('kin_groups'));

// @ts-expect-error -- a query has no relations
renamed.from('kin_members').select((g) => ({ x: related(g, 'group') }));
