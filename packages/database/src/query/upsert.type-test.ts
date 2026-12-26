// The types of insert or update: which columns onConflict() takes, what doUpdate() takes, and what runs.
import type { Connection, Decimal, Generated, JsonColumn, ModuleDatabase, Secret, Timestamp } from '../index.ts';
import { coalesce, databaseOf, sql, type InsertQuery, type OnConflict, type UpsertQuery } from './index.ts';

interface App {
  users: {
    id: Generated<number>;
    email: string;
    nick: string | null;
    visits: Generated<number>;
    price: Decimal | null;
    at: Timestamp;
    data: JsonColumn;
    password: Secret<string>;
    otp: Secret<string | null>;
  };
  posts: { id: Generated<number>; user_id: number; title: string };
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

declare const connection: Connection<App>;
declare const module: ModuleDatabase<App, { users: 'auth'; posts: 'blog' }, { users: true }, 'blog'>;
const db = databaseOf(connection);
const user = { email: 'a', at: new Date(), data: '{}', password: 'x' };
const insert = db.insertInto('users').values(user);

// --- the columns of the key: one, a list of them, also a secret one, which is only compared.
const conflict = insert.onConflict((u) => u.email);

insert.onConflict((u) => [u.id, u.email]);
insert.onConflict((u) => u.password);
insert.onConflict((u) => [u.email, u.otp]);
// @ts-expect-error no column
insert.onConflict(() => 'email');
// @ts-expect-error no column at all
insert.onConflict(() => []);
// @ts-expect-error no such column
insert.onConflict((u) => u.nope);
// @ts-expect-error a list that may be empty
insert.onConflict((u) => [u.email].slice(1));
// @ts-expect-error what is asked for is no column
insert.onConflict((u) => u.password.reveal());
// @ts-expect-error all columns of the row
insert.onConflict((u) => u);
// @ts-expect-error SQL of your own is no column
insert.onConflict((u) => sql<string>`lower(${u.email})`);
// @ts-expect-error nor in a list
insert.onConflict((u) => [u.id, sql<string>`lower(${u.email})`]);

// --- what the row that is there gets
conflict.doUpdate((u, excluded) => ({
  visits: sql<number>`${u.visits} + ${excluded.visits}`,
  nick: coalesce(excluded.nick, u.nick),
  at: excluded.at,
  data: excluded.data,
  price: excluded.price,
  password: excluded.password.reveal(),
  otp: u.password.reveal(),
}));
conflict.doUpdate(() => ({ nick: null, visits: undefined, price: '1.50' }));
// @ts-expect-error no such column
conflict.doUpdate(() => ({ nope: 1 }));
// @ts-expect-error nor in the new row
conflict.doUpdate((_, excluded) => ({ nick: excluded.nope }));
// @ts-expect-error another type
conflict.doUpdate((_, excluded) => ({ visits: excluded.email }));
// @ts-expect-error a column that may be NULL does not go into one that is not
conflict.doUpdate((_, excluded) => ({ email: excluded.nick }));
// @ts-expect-error a secret into a plain column
conflict.doUpdate((_, excluded) => ({ nick: excluded.password.reveal() }));
// @ts-expect-error a secret that is not asked for
conflict.doUpdate((_, excluded) => ({ password: excluded.password }));
// @ts-expect-error the whole row
conflict.doUpdate((_, excluded) => excluded);
// @ts-expect-error it takes a callback
conflict.doUpdate({ visits: 1 });
// @ts-expect-error it takes no argument
conflict.doNothing({ visits: 1 });

// --- what runs
const upsert = conflict.doUpdate((_, excluded) => ({ visits: excluded.visits }));

assert<Equal<typeof insert, InsertQuery<App, 'users'>>>();
assert<Equal<typeof conflict, OnConflict<App, 'users'>>>();
assert<Equal<typeof upsert, UpsertQuery<App, 'users'>>>();
assert<Equal<ReturnType<typeof conflict.doNothing>, UpsertQuery<App, 'users'>>>();
assert<Equal<ReturnType<typeof upsert.run>, Promise<number>>>();
const rows = conflict.doNothing().returning((u) => ({ id: u.id }));

assert<Equal<Awaited<ReturnType<typeof rows.first>>, { id: number } | undefined>>();
assert<Equal<Awaited<ReturnType<typeof rows.firstOrThrow>>, { id: number }>>();
void upsert.run({ signal: AbortSignal.timeout(1000) });
void rows.rows({ signal: AbortSignal.timeout(1000) });
// @ts-expect-error the signal, not what makes it
void upsert.run({ signal: new AbortController() });
// @ts-expect-error it does not say yet what happens
conflict.run();
// @ts-expect-error a secret is asked for
upsert.returning((u) => ({ p: u.password }));
// @ts-expect-error once is enough
upsert.onConflict((u) => u.email);

// --- only what says what happens on a conflict is an upsert.
declare function counted(upsert: UpsertQuery<App, 'users'>): void;

counted(upsert);
// @ts-expect-error a plain insert says nothing about it
counted(insert);
// @ts-expect-error nor does a delete
counted(db.deleteFrom('users').all());

async function awaited(): Promise<void> {
  // @ts-expect-error doUpdate() and run() are missing
  await conflict;
  // @ts-expect-error run() is missing
  await upsert;
}

void awaited;

// --- a module writes its own tables only.
// @ts-expect-error a table of another module is only read
databaseOf(module).insertInto('users');
databaseOf(module)
  .insertInto('posts')
  .values({ user_id: 1, title: 'a' })
  .onConflict((p) => p.id)
  .doUpdate((_, excluded) => ({ title: excluded.title }));
