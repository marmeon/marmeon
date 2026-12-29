// The types of insert, update and delete: what each column takes, and which tables a handle writes.
import { sql as kyselySql } from 'kysely';
import type {
  Connection,
  Decimal,
  Generated,
  JsonColumn,
  ModuleDatabase,
  ModuleTables,
  NewRowOf,
  RowUpdateOf,
  Secret,
  Timestamp,
  Transaction,
} from '../index.ts';
import type { KinTables } from './__fixtures__/kin.ts';
import {
  all,
  and,
  coalesce,
  countOf,
  databaseOf,
  exists,
  has,
  many,
  not,
  related,
  sql,
  type InsertQuery,
  type QueryRoot,
  type WriteQuery,
  type WritesOf,
} from './index.ts';

interface App {
  users: {
    id: Generated<number>;
    name: string;
    nick: string | null;
    role: 'admin' | 'guest';
    age: number | null;
    price: Decimal | null;
    at: Timestamp;
    left: Timestamp | null;
    seen: Generated<Timestamp | null>;
    data: JsonColumn;
    meta: JsonColumn | null;
    raw: Uint8Array | null;
    active: Generated<boolean>;
    password: Secret<string>;
    otp: Secret<string | null>;
    expires: Secret<Timestamp | null>;
    blob: Secret<JsonColumn | null>;
  };
  posts: { id: Generated<number>; user_id: number; title: string; token: Secret<string> };
  audits: { id: number };
  counters: { id: Generated<number>; n: Generated<number> };
}
interface Owners {
  users: 'auth';
  posts: 'blog';
  audits: 'auth';
  counters: 'auth';
}
interface Exposed {
  users: true;
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type RowsOf<Q> = Q extends { rows(): Promise<(infer R)[]> } ? R : never;

declare const connection: Connection<App>;
declare const module: ModuleDatabase<App, Owners, Exposed, 'blog'>;
declare const moduleTransaction: Transaction<ModuleTables<App, Owners, Exposed, 'blog'>>;
declare const maybe: string | undefined;
const db = databaseOf(connection);
const blog = databaseOf(module);
const user = { name: 'a', role: 'guest', at: new Date(), data: '{}', password: 'x' } as const;

// --- insert: what has no default is named, the rest may be left out, be undefined or be NULL where the column takes it.
db.insertInto('users').values(user);
db.insertInto('users').values([user, { ...user, nick: null, age: 5n, seen: undefined, active: undefined, price: '1.50' }]);
db.insertInto('users').values({
  ...user,
  nick: maybe,
  left: null,
  meta: null,
  raw: new Uint8Array(),
  otp: null,
  expires: new Date(),
});
db.insertInto('users').values([]);
// @ts-expect-error `password` is missing
db.insertInto('users').values({ name: 'a', role: 'guest', at: '', data: '{}' });
// @ts-expect-error a column that has to be named is not undefined
db.insertInto('users').values({ ...user, name: maybe });
// @ts-expect-error nor NULL
db.insertInto('users').values({ ...user, name: null });
// @ts-expect-error a default is no NULL
db.insertInto('users').values({ ...user, active: null });
// @ts-expect-error no such column
db.insertInto('users').values({ ...user, nope: 1 });
// @ts-expect-error nor in one of many rows
db.insertInto('users').values([user, { ...user, nope: 1 }]);
// @ts-expect-error a number is no text
db.insertInto('users').values({ ...user, name: 1 });
// @ts-expect-error text is none of the names
db.insertInto('users').values({ ...user, role: 'root' });
// @ts-expect-error JSON is written as its text
db.insertInto('users').values({ ...user, data: { a: 1 } });
// @ts-expect-error a promise is no row
db.insertInto('users').values(Promise.resolve(user));

// --- a column the table has not, also in a variable.
const misspelled = { ...user, nope: 1 };
const rows = [misspelled];
const optional = { ...user, nope: undefined };
const change = { name: 'a', nope: 1 };

// @ts-expect-error in a variable
db.insertInto('users').values(misspelled);
// @ts-expect-error in a variable that is one of many
db.insertInto('users').values([misspelled]);
// @ts-expect-error in a list
db.insertInto('users').values(rows);
// @ts-expect-error also where it holds undefined
db.insertInto('users').values(optional);
// @ts-expect-error in the changes of an update
db.update('users').set(change);

const fine = { ...user };

db.insertInto('users').values(fine);
db.insertInto('users').values([fine, { ...fine, nick: 'x' }]);
db.insertInto('users').values([] as const);
db.insertInto('users').values([fine] as readonly (typeof fine)[]);

// --- a table whose columns are all optional takes rows, not whatever has no column in common with it.
declare function load(): Promise<{ n: number }>;

db.insertInto('counters').values({});
db.insertInto('counters').values([{ n: 1 }, {}, { id: 2 }]);
db.insertInto('counters').values([]);
// @ts-expect-error the await is missing
db.insertInto('counters').values(load());
// @ts-expect-error text is no row
db.insertInto('counters').values('abc');
// @ts-expect-error no such column
db.insertInto('counters').values({ nope: 1 });
// @ts-expect-error nor text as the changes of an update
db.update('counters').set('abc');

// --- update: any column, by value or computed from the row.
db.update('users').set({ name: 'a', nick: null, seen: undefined, at: '2026-01-01T00:00:00Z' });
db.update('users').set((u) => ({
  nick: u.name,
  age: sql<number>`${u.age} + 1`,
  left: u.at,
  meta: u.data,
  active: coalesce(u.age.gt(1), false),
}));
db.update('users').set((u) => ({
  at: sql<string>`now()`,
  name: coalesce(u.nick, 'x'),
  price: u.price,
  otp: u.password.reveal(),
}));
db.update('users').set({ data: sql<string>`'{}'`, expires: sql<string>`now()` });
db.update('users').set((u) => ({ blob: u.data, expires: u.at, password: u.name }));
db.update('users').set({
  age: db
    .from('posts')
    .select((p, fn) => ({ n: fn.max(p.id) }))
    .asValue(),
});
db.update('users').set({
  left: db
    .from('users')
    .select((u, fn) => ({ at: fn.max(u.at) }))
    .asValue(),
});
// @ts-expect-error no such column
db.update('users').set({ nope: 1 });
// @ts-expect-error nor from a callback
db.update('users').set(() => ({ nope: 1 }));
db.update('users').set(() => ({ role: 'admin' }));
// @ts-expect-error nor another name than the column takes
db.update('users').set(() => ({ role: 'root' }));
// @ts-expect-error nor beside one that is there
db.update('users').set((u) => ({ nick: u.name, nope: 1 }));
// @ts-expect-error another type
db.update('users').set({ name: 1 });
// @ts-expect-error another type, computed
db.update('users').set((u) => ({ name: u.age }));
// @ts-expect-error a column that may be NULL does not go into one that is not
db.update('users').set((u) => ({ name: u.nick }));
// @ts-expect-error nor does a condition, which is NULL beside NULL
db.update('users').set((u) => ({ active: u.age.gt(1) }));
// @ts-expect-error text is no time
db.update('users').set((u) => ({ at: u.name }));
// @ts-expect-error JSON is no text
db.update('users').set((u) => ({ nick: u.data }));
// @ts-expect-error text is no JSON
db.update('users').set((u) => ({ data: u.name }));
// @ts-expect-error a query is asked for its value
db.update('users').set({ name: db.from('posts').select((p) => ({ t: p.title })) });
// @ts-expect-error SQL of the other entry point
db.update('users').set({ name: kyselySql<string>`1` });
// @ts-expect-error a list of columns
db.update('users').set([{ name: 'a' }]);

// --- a secret goes only into a secret column, and only when it is asked for.
// @ts-expect-error into a plain column
db.update('users').set((u) => ({ nick: u.password.reveal() }));
// @ts-expect-error also through coalesce()
db.update('users').set((u) => ({ nick: coalesce(u.otp.reveal(), 'x') }));
// @ts-expect-error a time
db.update('users').set((u) => ({ left: u.expires.reveal() }));
// @ts-expect-error JSON
db.update('users').set((u) => ({ meta: u.blob.reveal() }));
// @ts-expect-error unasked
db.update('users').set((u) => ({ otp: u.password }));
db.update('users').set({
  // @ts-expect-error from a query
  nick: db
    .from('users')
    .select((u) => ({ p: u.password.reveal() }))
    .limit(1)
    .asValue(),
});
db.update('users').set({
  otp: db
    .from('users')
    .select((u) => ({ p: u.password.reveal() }))
    .limit(1)
    .asValue(),
});

// --- which rows
db.deleteFrom('users').where((u) => and(u.id.eq(1), u.left.lt(new Date())));
db.deleteFrom('users').where((u) => u.password.equalsHash('x'));
db.deleteFrom('users')
  .where((u) => exists(db.from('posts').where((p) => p.user_id.eq(u.id))))
  .where((u) => u.active);
db.deleteFrom('users').all();
// @ts-expect-error a number is no condition
db.deleteFrom('users').where((u) => u.id);
// @ts-expect-error a value that may be missing would choose more rows
db.deleteFrom('users').whereIf(maybe, (u, name) => u.name.eq(name));
// @ts-expect-error a secret is asked for
db.deleteFrom('users').where((u) => u.password.eq('x'));
// @ts-expect-error nothing to run yet
db.update('users').run();
// @ts-expect-error nor here
db.insertInto('users').run();
const deleted = db
  .deleteFrom('users')
  .all()
  .returning((u) => ({ id: u.id }));

// @ts-expect-error its rows are what it gives, not their count
deleted.run();

// --- returning()
const given = db
  .insertInto('users')
  .values(user)
  .returning((u) => ({ id: u.id, at: u.at, d: u.data, n: u.nick, p: u.password.reveal() }));

assert<Equal<Omit<RowsOf<typeof given>, 'd'>, { id: number; at: string; n: string | null; p: string }>>();
const added = db.insertInto('users').values(user);

// @ts-expect-error a secret is asked for
added.returning((u) => ({ p: u.password }));
// @ts-expect-error the row itself
added.returning((u) => u);

// --- never awaited
async function awaited(): Promise<void> {
  // @ts-expect-error run() is missing
  await db.deleteFrom('users').all();
  // @ts-expect-error values() and run() are missing
  await db.insertInto('users');
  // @ts-expect-error set() and run() are missing
  await db.update('users');
  // @ts-expect-error rows() is missing
  await given;
}

void awaited;

// --- the tables of a module: its own, and never an exposed one.
blog.insertInto('posts').values({ user_id: 1, title: 'a', token: 'x' });
blog.update('posts').set((p) => ({ token: p.token.reveal() }));
databaseOf(moduleTransaction).deleteFrom('posts').all();
for (const handle of [blog, databaseOf(moduleTransaction)] as const) {
  // @ts-expect-error a table of another module
  handle.insertInto('users');
  // @ts-expect-error a table of another module
  handle.update('users');
  // @ts-expect-error a table of another module
  handle.deleteFrom('users');
  // @ts-expect-error a table no module exposed
  handle.deleteFrom('audits');
}

assert<Equal<keyof WritesOf<ModuleTables<App, Owners, Exposed, 'blog'>>, 'posts'>>();
assert<Equal<keyof WritesOf<App>, keyof App>>();

// --- relations: in the condition, in what is set, and all() in what is given back
declare const kin: Connection<KinTables>;
declare const members: ModuleDatabase<KinTables, { kin_notes: 'notes'; kin_groups: 'groups' }, { kin_groups: true }, 'notes'>;
const tables = databaseOf(kin);

tables
  .deleteFrom('kin_notes')
  .where((n) => has(n, 'replies', (replies) => replies.where((r) => r.done)))
  .where((n) => not(has(n, 'parent')))
  .where((n) => countOf(n, 'replies').lt(3));
tables.update('kin_notes').set((n) => ({ rank: countOf(n, 'replies'), done: coalesce(has(n, 'parent'), false) }));
tables
  .update('twin_users')
  .set((u) => ({ age: countOf(u, 'notes', (notes) => notes.where((n) => n.done)), active: has(u, 'badge') }));
// @ts-expect-error no such relation
tables.deleteFrom('kin_notes').where((n) => has(n, 'reply'));
// @ts-expect-error one row is not counted
tables.update('kin_notes').set((n) => ({ rank: countOf(n, 'parent') }));
// @ts-expect-error rows are no value of a column
tables.update('kin_notes').set((n) => ({ body: related(n, 'replies') }));
// @ts-expect-error nor of one that holds JSON
tables.update('twin_users').set(() => ({ data: many(tables.from('kin_notes')) }));
// @ts-expect-error a number is no text
tables.update('kin_notes').set((n) => ({ body: countOf(n, 'replies') }));

const notes = tables.deleteFrom('kin_notes').all();
const whole = notes.returning((n) => all(n));
const some = notes.returning((n) => ({ ...all(n, { except: ['body', 'rank', 'done'] }), more: n.rank }));
const keys = tables
  .insertInto('kin_keys')
  .values({ token: 'x', user_id: 1, name: 'a' })
  .returning((k) => all(k));

assert<
  Equal<
    RowsOf<typeof whole>,
    {
      id: number;
      group_id: number;
      user_id: number | null;
      parent_id: number | null;
      body: string | null;
      rank: number | null;
      done: boolean;
    }
  >
>();
assert<
  Equal<
    RowsOf<typeof some>,
    { id: number; group_id: number; user_id: number | null; parent_id: number | null; more: number | null }
  >
>();
assert<Equal<RowsOf<typeof keys>, { user_id: number; name: string }>>();
// @ts-expect-error no such column
notes.returning((n) => all(n, { except: ['nope'] }));
// @ts-expect-error a column taken out of the object would be given all the same
notes.returning((n) => {
  const { body: _, ...rest } = all(n);

  return rest;
});

// A write names the relations between the tables it may write, a read also those to an exposed one.
databaseOf(members)
  .deleteFrom('kin_notes')
  .where((n) => has(n, 'parent'));
databaseOf(members)
  .from('kin_notes')
  .where((n) => has(n, 'group'));
databaseOf(members)
  .deleteFrom('kin_notes')
  // @ts-expect-error a table of another module
  .where((n) => has(n, 'group'));

// --- one table
declare const either: 'users' | 'posts';

// @ts-expect-error the columns of either
db.insertInto(either);
// @ts-expect-error the columns of either
db.update(either);
// @ts-expect-error the columns of either
db.deleteFrom(either);

// --- rows as a repository takes them
export const insertRow = (row: NewRowOf<App['users']>) => db.insertInto('users').values(row).run();
export const insertRows = (rows: readonly NewRowOf<App['users']>[]) => db.insertInto('users').values(rows).run();
export const updateRow = (id: number, row: RowUpdateOf<App['users']>) =>
  db
    .update('users')
    .set(row)
    .where((u) => u.id.eq(id))
    .run();

// --- forms that are refused on purpose, each beside the one that works
declare const chosen: boolean;

// @ts-expect-error a row of one of two shapes: the columns are taken from one of them
db.insertInto('users').values(chosen ? user : { ...user, nick: 'x' });
db.insertInto('users').values({ ...user, ...(chosen && { nick: 'x' }) });

export const insertAny = <Row extends NewRowOf<App['users']>>(row: Row) =>
  // @ts-expect-error a row known by a type parameter may name a column the table has not
  db.insertInto('users').values(row);
export const updateAny = <Row extends NewRowOf<App['users']>>(row: Row) =>
  // @ts-expect-error the same for the changes of an update
  db.update('users').set(row);
export const updatePlain = (row: NewRowOf<App['users']>) => db.update('users').set(row);

declare const column: 'name' | 'nick';

// @ts-expect-error a computed key: which column is written is not known
db.update('users').set({ [column]: 'x' });
db.update('users').set(column === 'name' ? { name: 'x' } : { nick: 'x' });

// --- a table known by a type parameter, or not before run time
export const clear = <DB, T extends keyof DB & string>(root: QueryRoot<unknown, DB>, table: T) =>
  root.deleteFrom(table).all().run();
export const insertInto = <T extends 'users' | 'posts'>(
  table: T,
  rows: Parameters<ReturnType<typeof db.insertInto<T>>['values']>[0],
) => db.insertInto(table).values(rows).run();
export const ofPosts = (write: WriteQuery<App, 'posts'>) => write.where((p) => p.id.eq(1)).run();
export const giving = (insert: InsertQuery<App, 'posts'>) => insert.returning((p) => ({ id: p.id })).firstOrThrow();
void clear(db, 'users');
void insertInto('posts', { user_id: 1, title: 'a', token: 'x' });
void ofPosts(db.deleteFrom('posts'));
void ofPosts(db.update('posts').set({ title: 'a' }));

declare const loose: Connection<any>;
declare const wide: Connection<Record<string, Record<string, any>>>;

databaseOf(loose)
  .insertInto('anything')
  .values({ a: 1, b: new Date() })
  .returning((t: any) => ({ a: t.a }));
databaseOf(loose)
  .update('anything')
  .set((t: any) => ({ a: t.b }))
  .where((t: any) => t.a.eq(1));
databaseOf(loose).update('anything').set({ a: 1 }).all();
databaseOf(wide)
  .insertInto('anything')
  .values([{ a: 1 }]);
databaseOf(wide)
  .update('anything')
  .set({ a: 1 })
  .where((t) => (t['a'] as any).eq(1));
databaseOf(wide).deleteFrom('anything').all();
databaseOf<any>({} as any, 'x').deleteFrom('anything');

// A JSON column that `JsonTypes` declares as text takes no text column: its value is written as JSON.
declare module '../types.ts' {
  interface JsonTypes {
    'written_text.s': string;
  }
}
interface Written {
  id: Generated<number>;
  name: string;
  def: Generated<string>;
  s: JsonColumn<'written_text.s'>;
}
declare const written: QueryRoot<{ written: Written }, { written: Written }>;

// @ts-expect-error a text column is no JSON
written.update('written').set((u) => ({ s: u.name }));
written.update('written').set((u) => ({ s: u.s, name: u.def, def: u.name }));
written.update('written').set({ s: '"x"' });
written.insertInto('written').values({ name: 'x', s: '"x"' });

// A handle of `any` takes every callback.
export function ofAnyTable(transaction: Transaction<any>, link: Connection<any>) {
  void databaseOf(transaction)
    .update('x')
    .set({ a: 1 })
    .where((x) => x.id!.eq(1))
    .run();
  void databaseOf(transaction)
    .deleteFrom('x')
    .where((x) => x.id!.eq(1))
    .run();
  void databaseOf(transaction)
    .insertInto('x')
    .values({ id: 1 })
    .onConflict((x) => x.id!)
    .doNothing();
  void databaseOf(link)
    .from('x')
    .where((x) => x.id!.eq(1))
    .rows();
}

// set() takes the values or a callback, and a wrong column is told either way.
declare const partial: { name?: string };
declare const flag: boolean;
db.update('users').set(() => ({ role: 'admin' }));
db.update('users').set(() => ({ role: flag ? 'admin' : 'guest', name: undefined }));
db.update('users').set({ role: 'admin' });
db.update('users').set((u) => ({ name: sql<string>`upper(${u.name})`, seen: u.at }));
db.update('users').set(partial);
tables.update('twin_users').set((u) => ({ active: has(u, 'badge') }));
// @ts-expect-error a number is no title
db.update('posts').set((p) => ({ title: p.id }));
// @ts-expect-error no such column
db.update('posts').set((p) => ({ nope: p.title }));
// @ts-expect-error no text
db.update('users').set('x');
// @ts-expect-error a callback answers at once
db.update('users').set(async () => ({ name: 'x' }));

// A write that is generic over the table compares no more than a read does.
<K extends 'users' | 'posts'>(table: K) =>
  // @ts-expect-error text for a number
  db.deleteFrom(table).where((t) => t.id.eq('x'));
<K extends 'users' | 'posts'>(table: K) =>
  db
    .update(table)
    .set({} as never)
    // @ts-expect-error a list of text for a number
    .where((t) => t.id.in(['x']));

// A function has a name of its own, which makes it no values.
const renamed = (id: number) => ({ name: `user ${id}` });

// @ts-expect-error a callback that does not take the columns is no values either
db.update('users').set(renamed);
// @ts-expect-error nor is one that takes a column type the table does not have
db.update('users').set((u: { id: string }) => ({ name: u.id }));
// @ts-expect-error nor a class
db.update('users').set(class {});

// A variable that is one of several values is taken, also one that a flag chooses.
export function oneOfTwo(either: { name: string } | { role: 'admin' | 'guest' }) {
  db.update('users').set(either);
  db.update('users').set(flag ? { name: 'x' } : { role: 'admin' });
  db.update('users').set(flag ? either : { seen: null });
}

export function oneOfTwoWrong(either: { name: string } | { nope: number }) {
  // @ts-expect-error one of the values names a column the table does not have
  db.update('users').set(either);
}
