// The types of the repository of this entry point: its query, what an override may return, and where the two classes meet.
import type { RouteBinder } from '@marmeon/router';
import { rules as r, type QueryOfRepository, type RepositoryColumnOf, type RepositoryLike } from '@marmeon/validation';
import {
  Repository as KyselyRepository,
  type ModuleTables,
  type Connection,
  type Connections,
  type Generated,
  type Secret,
  type Transaction,
} from '../index.ts';
import type { RepositoryBase } from '../repository-base.ts';
import { databaseOf, Repository, type QueryRoot, type RepositoryQuery } from './index.ts';
import type { ReadsOf } from './types.ts';
import type { WritesOf } from './write-types.ts';

interface App {
  users: { id: Generated<number>; team_id: number; name: string; active: Generated<boolean>; password: Secret<string> };
  posts: { id: Generated<number>; user_id: number; title: string };
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}

type Shown = { id: number; team_id: number; name: string; active: boolean };

class Before extends KyselyRepository<'users', App> {
  static table = 'users' as const;
}
export class Users extends Repository<'users', App> {
  static table = 'users' as const;
  open(id: number) {
    return this.query()
      .where((u) => u.id.eq(id))
      .select((u) => ({ id: u.id, name: u.name }))
      .first();
  }

  page(request: { page: number }) {
    return this.paginate(
      this.query().orderBy((u) => u.name),
      request,
    );
  }

  rename(id: number, name: string) {
    return this.db
      .update('users')
      .set({ name })
      .where((u) => u.id.eq(id))
      .run();
  }

  nested() {
    return this.transaction(async (users) => users.rename(1, 'a'));
  }

  root() {
    assert<Equal<typeof this.db, QueryRoot<ReadsOf<App>, WritesOf<App>>>>();
  }

  async batches() {
    for await (const rows of this.chunk(10)) assert<Equal<typeof rows, Shown[]>>();
    for await (const rows of this.chunk(10, (query) => query.withTrashed().select((u) => ({ n: u.name }))))
      assert<Equal<typeof rows, { n: string }[]>>();
    // @ts-expect-error -- another query than the one it was given
    void this.chunk(10, () => this.db.from('posts'));
    // @ts-expect-error -- nothing
    void this.chunk(10, () => undefined);
    // @ts-expect-error -- without a callback the rows are those of the table
    const annotated: AsyncIterable<{ n: string }[]> = this.chunk(10);

    // @ts-expect-error -- and nothing else is named for them
    void this.chunk<{ n: string }>(10);
    void annotated;
  }
}
export class Narrowed extends Users {
  override query() {
    return super.query().where((u) => u.team_id.eq(1));
  }
}
export class Elsewhere extends Users {
  // @ts-expect-error -- an override returns the rows of its own table
  override query() {
    return this.db.from('posts');
  }
}
export class FromTheDatabase extends Users {
  // @ts-expect-error -- `from()` has the soft-deleted rows too
  override query() {
    return this.db.from('users');
  }
}
export class Fewer extends Users {
  // @ts-expect-error -- every method of the class gives whole rows
  override query() {
    return super.query().select((u) => ({ id: u.id }));
  }
}
export class PutTogether extends Users {
  // @ts-expect-error -- the rows of several queries, which take no condition of the repository
  override query() {
    return super.query().union(() => super.query());
  }
}
export class Trails extends Users {
  trail() {
    return this.query()
      .select((u) => ({ id: u.id, label: u.name }))
      .unionAll((db) => db.from('posts').select((p) => ({ id: p.id, label: p.title })))
      .orderBy((row) => row.id);
  }

  async pages() {
    const { data } = await this.paginate(this.trail(), { page: 1 });

    assert<Equal<typeof data, { id: number; label: string }[]>>();
    // @ts-expect-error -- which rows of the table a chain reads is said in each of its queries
    void this.trail().withTrashed();
    // @ts-expect-error -- another query than the one it was given
    void this.chunk(10, (query) => query.union(() => query));
  }
}
export class WithKysely extends Users {
  // @ts-expect-error -- a query of the other builder
  override query() {
    return new Before(null as never).query();
  }
}

declare const connections: Connections;
declare const trx: Transaction<App>;
declare const plain: Connection<App>;
const users = new Users(connections);

export const bound: Users = users.using(trx);
void users.using(plain).nested();
export const binder: RouteBinder<Shown> = users;
export const like: RepositoryLike = users;
export const base: RepositoryBase<any, any> = users;
// @ts-expect-error -- the two classes are not each other
export const mixed: KyselyRepository<any, any> = users;
// @ts-expect-error -- it takes the handle of a transaction or a connection, not the database of this entry point
void users.using(databaseOf(plain));
// @ts-expect-error -- only the class itself uses it
void users.db;
// @ts-expect-error -- no member gives the other builder's connection
void users.connection;
// @ts-expect-error -- nor its builder
void users.kysely;
// @ts-expect-error -- nor reads for it
void users.read;

assert<Equal<ReturnType<Users['query']> extends RepositoryQuery<App, 'users', infer Row, any> ? Row : never, Shown>>();
assert<Equal<RepositoryColumnOf<Users>, RepositoryColumnOf<Before>>>();
assert<Equal<RepositoryColumnOf<Users>, 'id' | 'team_id' | 'name' | 'active'>>();
assert<Equal<QueryOfRepository<Users>, ReturnType<Users['query']>>>();
assert<Equal<Awaited<ReturnType<Users['find']>>, Awaited<ReturnType<Before['find']>>>>();
// The same members by name, but `query()`, `paginate()` and `chunk()`, which have the types of their builder.
assert<
  Equal<Exclude<keyof Users, 'open' | 'page' | 'rename' | 'nested' | 'root' | 'batches' | symbol>, Exclude<keyof Before, symbol>>
>();

export const taken = r.string().unique(Users, 'name', { where: (query) => query.where((u) => u.team_id.eq(1)) });
export const scoped = r
  .string()
  .exists(Narrowed, 'name', { where: (query, ctx: { id: number }) => query.where((u) => u.team_id.eq(ctx.id)) });
// @ts-expect-error -- no column of the rows
export const wrong = r.string().unique(Users, 'nme');
// @ts-expect-error -- a secret column is none of them
export const secret = r.string().unique(Users, 'password');
// @ts-expect-error -- a `where` adds conditions, and no rows of another query
export const joined = r.string().unique(Users, 'name', { where: (query) => query.union(() => query) });
// @ts-expect-error -- a `where` returns the whole rows, and this one selects fewer columns
export const other = r.string().unique(Users, 'name', { where: () => users.query().select((u) => ({ id: u.id })) });

interface Company {
  accounts: { id: Generated<number>; name: string };
  notes: { id: Generated<number>; account_id: number; body: string };
}
/** The notes module's view: its own table, and `accounts` exposed by another module — read, never written. */
export type NotesView = ModuleTables<Company, { accounts: 'auth'; notes: 'notes' }, { accounts: true }, 'notes'>;

export class ViewedNotes extends Repository<'notes', NotesView> {
  static table = 'notes' as const;

  across() {
    void this.db.update('notes');
    // @ts-expect-error -- another module's table is not written
    void this.db.update('accounts');
    // @ts-expect-error -- nor deleted from
    void this.db.deleteFrom('accounts');

    return this.db.from('accounts').where((a) => a.name.ne(''));
  }

  async batches() {
    for await (const rows of this.chunk(5, (query) => query.where((n) => n.body.ne(''))))
      assert<Equal<(typeof rows)[0]['body'], string>>();
  }
}

/** A query of one builder is no query of the other's `paginate()`. */
export class Pages extends Users {
  crossed() {
    // @ts-expect-error -- a Kysely query
    void this.paginate(new Before(connections).query().selectAll().orderBy('id'));
  }
}
export class KyselyPages extends Before {
  crossed() {
    // @ts-expect-error -- a query of the query builder
    void this.paginate(users.query().orderBy((u) => u.id));
  }
}
