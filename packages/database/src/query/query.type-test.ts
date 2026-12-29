// The types of the entry point: which tables a handle reads, and what whereIf() and orderBy() refuse.
import { sql } from 'kysely';
import { paginate, type Repository } from '../index.ts';
import type {
  Connection,
  Connections as AppConnections,
  Generated,
  Json,
  JsonColumn,
  ModuleDatabase,
  ModuleTables,
  Secret,
  Timestamp,
  Transaction,
} from '../index.ts';
import {
  databaseOf,
  type Condition,
  type Connections,
  type Database,
  type Expr,
  type ModuleRoot,
  type QueryFrom,
  type QueryRoot,
  type QuerySource,
  sql as statement,
  type SqlExpr,
  type TableSelectQuery,
} from './index.ts';
import type { Reads } from './types.ts';

interface App {
  users: {
    id: Generated<number>;
    name: string;
    password: Secret<string>;
    at: Timestamp;
    seen: Generated<Timestamp | null>;
    data: JsonColumn;
    left: Timestamp | null;
    meta: JsonColumn | null;
    otp: Secret<string | null>;
    active: Generated<boolean>;
  };
  posts: { id: Generated<number>; user_id: number; title: string; token: Secret<string> };
  audits: { id: number };
}
interface Owners {
  users: 'auth';
  posts: 'blog';
  audits: 'auth';
}
interface Exposed {
  users: true;
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type RowsOf<Q> = Q extends { rows(): Promise<(infer R)[]> } ? R : never;

declare const connections: Connections;
declare const connection: Connection<App>;
declare const trx: Transaction<App>;
declare const module: ModuleDatabase<App, Owners, Exposed, 'blog'>;
declare const moduleTransaction: Transaction<ModuleTables<App, Owners, Exposed, 'blog'>>;
const db = databaseOf(connection);
const blog = databaseOf(module);

connections satisfies AppConnections;
db satisfies QueryRoot<App, App>;
databaseOf<App>(connections, 'reporting') satisfies QueryRoot<App, App>;
databaseOf(trx) satisfies QueryRoot<App, App>;

// A module reads its own tables with their secrets, and an exposed one without: times still take a Date, JSON is still not compared.
blog.from('posts').select((p) => ({ token: p.token.reveal() }));
databaseOf(moduleTransaction)
  .from('posts')
  .select((p) => ({ token: p.token.reveal() }));
blog
  .from('users')
  .where((u) => u.at.gt(new Date()))
  .where((u) => u.seen.lt(new Date()))
  .where((u) => u.active);
assert<
  Equal<
    RowsOf<ReturnType<typeof exposed>>,
    {
      id: number;
      name: string;
      at: string;
      seen: string | null;
      data: Json;
      left: string | null;
      meta: Json | null;
      active: boolean;
    }
  >
>();
assert<Equal<RowsOf<ReturnType<typeof exposed>>, RowsOf<ReturnType<typeof own>>>>();
function exposed() {
  return blog.from('users');
}

function own() {
  return db.from('users');
}

// @ts-expect-error JSON of an exposed table is not compared
blog.from('users').where((u) => u.data.eq('x'));
// @ts-expect-error nor sorted
blog.from('users').orderBy((u) => u.data);
// @ts-expect-error a secret of an exposed table is not asked for
blog.from('users').select((u) => ({ password: u.password.reveal() }));
// The same holds for a nullable column.
blog.from('users').where((u) => u.left.lt(new Date()));
// @ts-expect-error nullable JSON of an exposed table is not compared
blog.from('users').where((u) => u.meta.eq('x'));
// @ts-expect-error nor sorted
blog.from('users').orderBy((u) => u.meta);
// @ts-expect-error a nullable secret of an exposed table is not asked for
blog.from('users').select((u) => ({ otp: u.otp.reveal() }));
// @ts-expect-error a table no module exposed
blog.from('audits');
// @ts-expect-error the same as a joined table
blog.from({ p: 'posts' }).innerJoin({ a: 'audits' }, ({ p, a }) => a.id.eq(p.id));
type Read<Q> = Q extends ModuleRoot<infer R, any> ? R : never;
// @ts-expect-error a module's handle does not read every table
blog satisfies Reads<App>;
// @ts-expect-error nor may a write of it touch every table
blog satisfies QueryRoot<Read<typeof blog>, App>;
// A whole statement is text that nobody reads, so only a database without a module sends one.
declare const whole: SqlExpr<{ n: number }>;
void db.rows(whole);
void db.first(statement<{ n: number }>`select 1 as n`);
void databaseOf<App>(connections, 'reporting').run(whole);
void databaseOf(trx).run(whole);
// @ts-expect-error a module's database sends no whole statement
void blog.rows(whole);
// @ts-expect-error nor its first row
void blog.first(whole);
// @ts-expect-error nor a write
void blog.run(whole);
void module.transaction().execute(async (inner) => {
  // @ts-expect-error nor does the transaction of a module's database
  await databaseOf(inner).run(whole);
});
// @ts-expect-error a name beside a handle
databaseOf(trx, 'reporting');
// @ts-expect-error what databaseOf() returns is no handle of the connection
databaseOf(db);
// @ts-expect-error nor is it one for Kysely's methods
db.selectFrom('users');
// @ts-expect-error and a handle of the connection has no from()
connection.from('users');

declare const flag: boolean;
declare const text: string | undefined;
declare const both: false | string;
declare const anything: any;
declare const unknown: unknown;
const users = db.from('users');
const named = db.from({ u: 'users' }).innerJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id));
const isMine = (u: { id: Expr<number> }, id: number): Condition => u.id.eq(id);

users
  .whereIf(text, (u, value) => u.name.eq(value))
  .whereIf(text, (u) => u.name.isNull())
  .whereIf(flag, (u, on) => u.active.eq(on))
  .whereIf(flag || undefined, (u) => u.active.eq(true))
  .whereIf(flag ? 1 : null, isMine)
  .whereIf(anything, (u) => u.active.eq(true));
named
  .whereIf(text, ({ u }, value) => u.name.eq(value))
  .whereIf(flag, ({ u }, on) => u.active.eq(on))
  .whereIf(flag ? 'x' : undefined, ({ p }) => p.title.eq('x'));
export function filtered<V extends string | undefined>(value: V) {
  return users.whereIf(value, (u, name) => u.name.eq(name));
}

// @ts-expect-error a switch: false would add the condition too
users.whereIf(flag, (u) => u.active.eq(true));
// @ts-expect-error the same without a parameter
users.whereIf(flag, () => users as never);
// @ts-expect-error the same on named sources
named.whereIf(flag, ({ u }) => u.active.eq(true));
// @ts-expect-error a value that can be false
users.whereIf(unknown, (u) => u.active.eq(true));
// @ts-expect-error flag && text: the value of the condition can be false
users.whereIf(both, (u, value) => u.name.eq(value));

users.orderBy((u) => u.seen, 'desc', { nulls: 'last' }).orderBy((u) => u.id, undefined, { nulls: undefined });
named.orderBy(({ u }) => u.seen, 'asc', { nulls: 'first' });
// @ts-expect-error another place
users.orderBy((u) => u.seen, 'asc', { nulls: 'top' });
// @ts-expect-error the place alone
users.orderBy((u) => u.seen, 'asc', 'last');
// @ts-expect-error another option
users.orderBy((u) => u.seen, 'asc', { null: 'last' });

declare const query: ReturnType<typeof connection.selectFrom<'users'>>;
declare const name: Expr<string>;
// @ts-expect-error a query of Kysely as an operand
users.where((u) => u.name.eq(query.select('name')));
// @ts-expect-error Kysely's sql as an operand
users.where((u) => u.name.eq(sql<string>`x`));
// @ts-expect-error a column of the builder in Kysely's where()
connection.selectFrom('users').where('name', '=', name);

// Today's methods take none of the builder's: a query of it, or its `Database`.
declare const repository: Repository<'users', App>;
declare const injected: Database;
void paginate(connection, connection.selectFrom('users').selectAll());
repository.using(connection);
// @ts-expect-error a query of the builder in today's paginate()
void paginate(connection, users);
// @ts-expect-error the builder's `Database` in using()
repository.using(injected);

// The schema and the name of each source are part of a query's type, which relations and set operations read.
type Carried<Q> =
  Q extends QueryFrom<any, infer S>
    ? { -readonly [A in keyof S]: S[A] extends QuerySource<any, infer N, infer DB, infer Name> ? [DB, Name, N] : never }
    : never;
type CarriedByTable<Q> = Q extends TableSelectQuery<infer DB, infer Name, any, any> ? [DB, Name] : never;
type AppRead = Read<typeof db>;
const joinedLeft = db.from({ u: 'users' }).leftJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id));
const joinedRight = db.from({ u: 'users' }).rightJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id));

assert<Equal<Carried<typeof joinedLeft>, { u: [AppRead, 'users', never]; p: [AppRead, 'posts', null] }>>();
assert<Equal<Carried<typeof joinedRight>, { u: [AppRead, 'users', null]; p: [AppRead, 'posts', never] }>>();
const picked = users.where((u) => u.active).select((u) => ({ id: u.id }));

assert<Equal<CarriedByTable<typeof users>, [AppRead, 'users']>>();
assert<Equal<CarriedByTable<typeof picked>, [AppRead, 'users']>>();
