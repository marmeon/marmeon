import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';

// An app that emits declarations has to name what a method of it returns, by the package's name. The cases are text, not files of
// this package: they augment `Tables`, and by a relative path every type could be named.

const repository = join(import.meta.dirname, '../../../..');
const database = join(import.meta.dirname, '../..');

/** Every kind of thing a class can return: a database, and a query at each of its steps. */
const CASES = `import { Connections as AppConnections, Database as Old, type Connection, type Generated, type JsonColumn, type ModuleDatabase, type Secret, type Timestamp, type Transaction } from '@marmeon/database';
import { all, and, coalesce, Connections, constant, countOf, cursorPaginate, Database, databaseOf, exists, has, many, not, one, or, paginate, related, sql, type CursorEncrypter } from '@marmeon/database/query';

declare module '@marmeon/database' {
  interface Tables { users: Users; posts: Posts; audits: { id: number } }
  interface TableOwners { users: 'auth'; posts: 'blog'; audits: 'auth' }
  interface ExposedTables { users: true }
  interface Modules { auth: true; blog: true }
  interface Relations {
    users: { posts: { kind: 'hasMany'; table: 'posts'; foreignKey: 'user_id'; localKey: 'id'; targetKey: 'user_id' } };
    posts: { user: { kind: 'belongsTo'; table: 'users'; foreignKey: 'user_id'; localKey: 'user_id'; targetKey: 'id'; nullable: false } };
  }
}
export interface Users { id: Generated<number>; name: string; password: Secret<string>; blob: Secret<JsonColumn>; at: Timestamp; seen: Generated<Timestamp | null>; data: JsonColumn; active: Generated<boolean> }
export interface Posts { id: Generated<number>; user_id: number; title: string; token: Secret<string> }
export interface Sales { sales: { id: number; total: string } }

export class Whole {
  readonly #db: Database;
  constructor(db: Database) { this.#db = db; }
  table() { return this.#db.from('users'); }
  picked() { return this.#db.from('users').where((u) => u.active).select((u) => ({ id: u.id, at: u.at })); }
  optional(on: boolean) { return this.#db.from('users').select((u) => ({ id: u.id, at: on ? u.at : undefined })); }
  json() { return this.#db.from('users').select((u) => ({ data: u.data })); }
  revealed() { return this.#db.from('users').select((u) => ({ p: u.password.reveal(), b: u.blob.reveal(), ok: u.password.equalsHash('x') })); }
  compared() { return this.#db.from('users').select((u) => ({ on: u.id.gt(3) })); }
  source() { return this.#db.from({ u: 'users' }); }
  inner() { return this.#db.from({ u: 'users' }).innerJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id)); }
  left() { return this.#db.from({ u: 'users' }).leftJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id)); }
  right() { return this.#db.from({ u: 'users' }).rightJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id)); }
  full() { return this.#db.from({ u: 'users' }).fullJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id)); }
  leftPicked() { return this.left().select(({ u, p }) => ({ name: u.name, title: p.title, t: p.token.reveal() })); }
  rows() { return this.#db.from('users').rows(); }
  grouped() { return this.#db.from({ p: 'posts' }).groupBy(({ p }) => p.user_id); }
  counted() { return this.grouped().having((_, fn) => fn.count().gt(1)).select(({ p }, fn) => ({ user: p.user_id, posts: fn.count(), last: fn.max(p.title) })); }
  total() { return this.#db.from('users').select((u, fn) => ({ n: fn.count(), at: fn.max(u.at) })); }
  names() { return this.#db.from('users').select((u) => ({ name: u.name })).distinct(); }
  derived() { return this.#db.from({ u: 'users' }).leftJoin({ c: this.counted() }, ({ u, c }) => c.user.eq(u.id)); }
  derivedPicked() { return this.derived().select(({ u, c }) => ({ name: u.name, posts: coalesce(c.posts, 0) })); }
  ofRevealed() { return this.#db.from({ s: this.revealed() }); }
  ofTable() { return this.#db.from({ s: this.table() }).select(({ s }) => ({ data: s.data, at: s.at })); }
  value() { return this.#db.from('users').select((u, fn) => ({ at: fn.max(u.at) })).asValue(); }
  secretValue() { return this.#db.from('users').select((u) => ({ p: u.password.reveal() })).limit(1).asValue(); }
  secretJson() { return this.#db.from('users').select((u) => ({ b: u.blob.reveal() })).limit(1).asValue(); }
  jsonValue() { return this.#db.from('users').select((u) => ({ d: u.data })).limit(1).asValue(); }
  piece() { return sql<string>\`upper(\${'x'})\`; }
  withPiece() { return this.#db.from('users').select((u) => ({ n: sql<string>\`upper(\${u.name})\`, ok: or(u.active, not(and(u.active, exists(this.table())))) })); }
  statement() { return this.#db.rows(sql<{ id: number }>\`select 1 as id\`); }
  one() { return this.#db.first(sql<{ id: number }>\`select 1 as id\`); }
  whole() { return this.#db.from('users').select((u) => ({ ...all(u, { except: ['data'] }), posts: related(u, 'posts') })); }
  everything() { return this.#db.from('users').select((u) => all(u)); }
  listed() { return this.#db.from('users').select((u) => ({ posts: related(u, 'posts', (posts) => posts.where((p) => p.id.gt(1)).orderBy((p) => p.id).select((p) => ({ id: p.id, by: related(p, 'user') }))) })); }
  owner() { return this.#db.from({ p: 'posts' }).select(({ p }) => ({ by: related(p, 'user', (user) => user.select((u) => ({ at: u.at, data: u.data }))) })); }
  asked() { return this.#db.from('users').where((u) => has(u, 'posts')).select((u) => ({ posts: countOf(u, 'posts'), some: has(u, 'posts', (posts) => posts.where((p) => p.id.gt(1))) })); }
  nested() { return this.#db.from('users').select((u) => ({ all: many(this.picked()), last: one(this.#db.from('posts').where((p) => p.user_id.eq(u.id))) })); }
  ofRelation() { return this.#db.from({ s: this.listed() }).select(({ s }) => ({ posts: s.posts })); }
  relationValue() { return this.listed().limit(1).asValue(); }
  written() { return this.#db.run(sql\`delete from posts\`); }
  into() { return this.#db.insertInto('users'); }
  inserted() { return this.into().values({ name: 'a', password: 'b', blob: '{}', at: new Date(), data: '{}' }); }
  gave() { return this.inserted().returning((u) => ({ id: u.id, at: u.at, d: u.data, p: u.password.reveal() })); }
  gaveRows() { return this.gave().rows(); }
  conflicting() { return this.inserted().onConflict((u) => [u.id, u.password]); }
  upserted() { return this.conflicting().doUpdate((u, excluded) => ({ at: excluded.at, name: coalesce(excluded.name, u.name) })); }
  upsertedGave() { return this.upserted().returning((u) => ({ id: u.id, d: u.data })); }
  leftAlone() { return this.conflicting().doNothing(); }
  updating() { return this.#db.update('users'); }
  updated() { return this.updating().set((u) => ({ name: sql<string>\`upper(\${u.name})\`, seen: u.at })).where((u) => u.id.eq(1)); }
  updatedGave() { return this.updated().returning((u) => ({ id: u.id })); }
  deleted() { return this.#db.deleteFrom('posts').all(); }
  changedBy() { return this.updating().set((u) => ({ active: coalesce(has(u, 'posts'), false) })).where((u) => countOf(u, 'posts').gt(1)); }
  gaveWhole() { return this.changedBy().returning((u) => ({ ...all(u, { except: ['data'] }), more: u.name })); }
  many(title: string) { return this.#db.insertInto('posts').values([{ user_id: 1, title, token: 'x' }]); }
  page() { return paginate(this.picked()); }
  after(encrypter: CursorEncrypter) { return cursorPaginate(this.picked(), { column: 'at', encrypter }); }
  locked() { return this.picked().forUpdate({ skipLocked: true }); }
  streamed() { return this.picked().stream(); }
  together() { return this.picked().union((db) => db.from('posts').select((p) => ({ id: p.id, at: constant(new Date()) }))); }
  sorted() { return this.together().orderBy((r) => r.at, 'desc').limit(3); }
  feed() { return this.#db.from('users').select((u) => ({ kind: constant('user'), id: u.id, p: u.password.reveal() })).unionAll((db) => db.from('posts').select((p) => ({ kind: constant('post'), id: p.id, p: constant(null) }))); }
  ofFeed() { return this.#db.from({ f: this.feed() }); }
  without() { return this.#db.from('posts').except(() => this.#db.from('posts').where((p) => p.id.gt(1))).intersect((db) => db.from('posts')); }
  named() { return this.#db.cte('recent', (db) => db.from('users').select((u) => ({ id: u.id, at: u.at, d: u.data, p: u.password.reveal() }))); }
  ofNamed() { return this.named().from('recent'); }
  joinedNamed() { return this.named().cte('more', (db) => db.from('recent')).from({ m: 'more' }).leftJoin({ r: 'recent' }, ({ m, r }) => r.id.eq(m.id)).select(({ m, r }) => ({ id: m.id, p: r.p.reveal() })); }
  tree() { return this.#db.recursiveCte('tree', { start: (db) => db.from('posts').select((p) => ({ id: p.id, up: constant(null) })), next: (db) => db.from({ t: 'tree' }).innerJoin({ p: 'posts' }, ({ t, p }) => p.user_id.eq(t.id)).select(({ t, p }) => ({ id: p.id, up: t.id })) }); }
  ofTree() { return this.tree().from('tree'); }
  deep() { return this.#db.recursiveCte('tree', { start: (db) => db.from('posts').select((p) => ({ id: p.id, text: p.title })), next: (db) => db.from('tree').select((t) => ({ id: t.id, text: sql<string>\`\${t.text}\` })), maxDepth: 3 }).from('tree').where((t) => t.depth.gt(1)); }
  db() { return this.#db; }
}
export class Mine {
  readonly #db: Database<'blog'>;
  readonly #old: Old<'blog'>;
  constructor(db: Database<'blog'>, old: Old<'blog'>) { this.#db = db; this.#old = old; }
  exposed() { return this.#db.from('users'); }
  related() { return this.#db.from('posts').select((p) => ({ by: related(p, 'user') })); }
  page() { return paginate(this.exposed()); }
  own() { return this.#db.from('posts').select((p) => ({ t: p.token.reveal() })); }
  joined() { return this.#db.from({ p: 'posts' }).leftJoin({ u: 'users' }, ({ u, p }) => p.user_id.eq(u.id)); }
  moved() { return databaseOf(this.#old); }
  movedRead() { return databaseOf(this.#old).from('users'); }
  named() { return this.#db.cte('mine', (db) => db.from('posts')); }
  ofNamed() { return this.named().from({ m: 'mine' }).innerJoin({ u: 'users' }, ({ m, u }) => u.id.eq(m.user_id)); }
  movedWrite() { return databaseOf(this.#old).deleteFrom('posts'); }
  ownInsert() { return this.#db.insertInto('posts').values({ user_id: 1, title: 'a', token: 'x' }).returning((p) => ({ id: p.id })); }
  db() { return this.#db; }
}
export const byName = (c: Connections) => databaseOf<Sales>(c, 'reporting');
export const byDefault = (c: AppConnections) => databaseOf(c);
export const ofConnection = (c: Connection<Sales>) => databaseOf(c);
export const ofTransaction = (c: Transaction<Sales>) => databaseOf(c);
export const ofSales = (c: Transaction<Sales>) => databaseOf(c).from('sales').where((s) => s.id.gt(1));
export const ofModule = (c: ModuleDatabase<Sales & { users: Users }, { sales: 'x'; users: 'auth' }, { users: true }, 'x'>) => databaseOf(c);
`;

/** A class that imports the entry point alone. */
const ONLY = `// Imports the new entry alone, as an app's class does.
import { Connections, Database, databaseOf, sql, type SqlExpr } from '@marmeon/database/query';
export class Only {
  constructor(private_: Database, mine: Database<'blog'>) { this.#db = private_; this.#mine = mine; }
  #db: Database; #mine: Database<'blog'>;
  q() { return this.#db.from('users').select((u) => ({ id: u.id, data: u.data, p: u.password.reveal() })); }
  whole() { return this.#db.from('users'); }
  mine() { return this.#mine.from('users'); }
  join() { return this.#mine.from({ p: 'posts' }).leftJoin({ u: 'users' }, ({ u, p }) => p.user_id.eq(u.id)); }
  root() { return this.#mine; }
  named() { return this.#mine.cte('own', (db) => db.from('posts')); }
  ofNamed() { return this.named().from('own'); }
  change() { return this.#db.update('users').set({ name: 'a' }).where((u) => u.id.eq(1)); }
  add() { return this.#mine.insertInto('posts'); }
  everything() { return this.#db.run(sql<number>\`delete from posts\`); }
  none(statement: SqlExpr<{ n: number }>) {
    // @ts-expect-error -- a module's database sends no whole statement
    void this.#mine.rows(statement);
    // @ts-expect-error -- nor its first row
    void this.#mine.first(statement);
    // @ts-expect-error -- nor a write
    void this.#mine.run(statement);
  }
}
export const other = (c: Connections) => databaseOf(c, 'reporting');
`;

/** A repository and the classes below it. */
const REPOSITORY = `import { all, Database, paginate, related, Repository, sql, type RepositoryQuery } from '@marmeon/database/query';
import type { ExposedTables, ModuleTables, TableOwners, Tables } from '@marmeon/database';
export type BlogView = ModuleTables<Tables, TableOwners, ExposedTables, 'blog'>;
export class BlogPostRepository extends Repository<'posts', BlogView> {
  static table = 'posts' as const;
  module(): Database<'blog'> { return this.db; }
  database() { return this.db; }
  open() { return this.query().where((p) => p.title.ne('')); }
  batches() { return this.chunk(100); }
  exposed() {
    // @ts-expect-error -- another module's table is not written
    void this.db.update('users');
    // @ts-expect-error -- exposed JSON is not compared
    void this.db.from('users').where((u) => u.data.eq('{}'));
    return this.db.from('users').where((u) => u.at.gt(new Date()));
  }
  titles() { return this.chunk(100, (query) => query.select((p) => ({ title: p.title }))); }
}
export class UserRepository extends Repository<'users'> {
  static table = 'users' as const;
  static routeKey = 'name';
  open() { return this.query().where((u) => u.active); }
  names() { return this.open().select((u) => ({ name: u.name })); }
  withPosts() { return this.query().select((u) => ({ ...all(u), posts: related(u, 'posts') })); }
  trashed() { return this.query().withTrashed(); }
  page(page: number) { return this.paginate(this.names(), { page }); }
  trail() { return this.names().unionAll((db) => db.from('posts').select((p) => ({ name: p.title }))).orderBy((r) => r.name); }
  trailPage(page: number) { return this.paginate(this.trail(), { page }); }
  others() { return this.query().unionAll(() => this.open()); }
  batches() { return this.chunk(100, (query) => query.select((u) => ({ id: u.id }))); }
  whole() { return this.chunk(100); }
  database() { return this.db; }
  asWhole(): Database { return this.db; }
  copy() { return this.transaction(async (users) => users.db.run(sql\`insert into posts (title) select name from users\`)); }
  other() { return paginate(this.db.from('posts')); }
}
export class ActiveUsers extends UserRepository {
  override query() { return super.query().where((u) => u.active); }
}
export const named = <Row, Sel>(query: RepositoryQuery<Tables, 'users', Row, Sel>) => query.where((u) => u.name.ne(''));
export const both = (users: ActiveUsers) => named(users.query());
`;

/** Helpers that take a query. */
const HELPER = `import { coalesce, Database, sql, type Combined, type Condition, type Expr, type Selected, type SelectQuery, type SqlExpr, type TableSelectQuery, type UpsertQuery, type WriteQuery, type WrittenRows } from '@marmeon/database/query';
import type { Tables } from '@marmeon/database';
export const firstTwo = <Row>(query: SelectQuery<Row>) => query.limit(2).rows();
export const ids = (query: SelectQuery<{ id: number }>) => query;
export const recent = <Row, Sel>(query: TableSelectQuery<Tables, 'users', Row, Sel>) => query.orderBy((u) => u.at, 'desc');
export const twice = <DB, Row, Sel>(query: Selected<DB, Row, Sel>) => query.unionAll(() => query as never);
export const newest = <DB>(query: Combined<DB, { id: number }>) => query.orderBy((r) => r.id, 'desc');
export const upper = (of: Expr<string | null>): SqlExpr<string> => sql<string>\`upper(\${of})\`;
export const orZero = (of: Expr<number | null>) => coalesce(of, 0);
export const isIn = (of: Expr<number>, query: SelectQuery<{ id: number }>): Condition => of.in(query);
export const ofUser = (write: WriteQuery<Tables, 'posts'>, id: number) => write.where((p) => p.user_id.eq(id));
export const count = (upsert: UpsertQuery<Tables, 'posts'>) => upsert.run();
export const one = <Row>(write: WrittenRows<Row>) => write.firstOrThrow();
export async function writes(db: Database) {
  await ofUser(db.update('posts').set({ title: 'a' }), 1).run();
  await ofUser(db.deleteFrom('posts'), 1).run();
  await count(db.insertInto('posts').values({ user_id: 1, title: 'a', token: 'x' }).onConflict((p) => p.id).doNothing());
  const id: { id: number } = await one(db.deleteFrom('posts').all().returning((p) => ({ id: p.id })));
  // @ts-expect-error another table
  ofUser(db.deleteFrom('users'), 1);
  return id;
}
export async function used(db: Database) {
  const a: { id: number }[] = await firstTwo(db.from('users').select((u) => ({ id: u.id })));
  const b: { id: number; name: string }[] = await firstTwo(db.from('users'));
  const c: { t: string | null }[] = await firstTwo(db.from({ u: 'users' }).leftJoin({ p: 'posts' }, ({ u, p }) => p.user_id.eq(u.id)).select(({ p }) => ({ t: p.title })));
  const e: { n: number }[] = await firstTwo(db.from({ p: 'posts' }).groupBy(({ p }) => p.user_id).select((_, fn) => ({ n: fn.count() })));
  const d: { id: number }[] = await recent(db.from('users').select((u) => ({ id: u.id }))).rows();
  ids(db.from('users').select((u) => ({ id: u.id })));
  ids(db.from('users'));
  // @ts-expect-error another row
  ids(db.from('users').select((u) => ({ name: u.name })));
  // @ts-expect-error no select() yet
  firstTwo(db.from({ u: 'users' }));
  // @ts-expect-error another table
  recent(db.from('posts'));
  return [a, b, c, d, e];
}
`;

/** Returns the columns of a callback, which have no public name. */
const CONTROL = `import type { Database } from '@marmeon/database/query';
declare function picked<R>(db: Database, pick: (user: Parameters<Parameters<ReturnType<typeof users>['where']>[0]>[0]) => R): R;
const users = (db: Database) => db.from('users');
export const columns = (db: Database) => picked(db, (user) => user);
`;

function emit(files: Record<string, string>) {
  const root = workspaceTempDir('marmeon-query-declarations-');

  mkdirSync(join(root, 'node_modules/@marmeon'), { recursive: true });
  symlinkSync(database, join(root, 'node_modules/@marmeon/database'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      extends: join(repository, 'tsconfig.base.json'),
      compilerOptions: {
        emitDeclarationOnly: true,
        declarationMap: false,
        outDir: 'out',
        // The sources of the framework are part of the program.
        rootDir: repository,
      },
      files: Object.keys(files),
    }),
  );
  const { status, stdout, stderr } = spawnSync(join(repository, 'node_modules/.bin/tsc'), ['-p', root], { encoding: 'utf8' });
  const emitted = (name: string) => readFileSync(join(root, 'out', relative(repository, root), name), 'utf8');

  return { status, output: `${stdout}${stderr}`, emitted };
}

describe('the types of the entry point in declarations an app emits', () => {
  let app: ReturnType<typeof emit>;

  beforeAll(() => {
    app = emit({ 'cases.ts': CASES, 'only.ts': ONLY, 'helper.ts': HELPER, 'repository.ts': REPOSITORY });
  }, 60_000);

  it('emits a declaration for every query and database a class can return', () => {
    expect(app.output).toBe('');
    expect(app.status).toBe(0);
    for (const name of ['cases.d.ts', 'only.d.ts', 'repository.d.ts'])
      expect(app.emitted(name), name).not.toMatch(/import\("\.\.?\//);
  });

  it('takes a query in a helper by `SelectQuery` and `TableSelectQuery`', () => {
    expect(app.output).toBe('');
    expect(app.emitted('helper.d.ts')).toMatch(/SelectQuery<[\s\S]*TableSelectQuery</);
  });

  it('lists the relations of the table for a name that is none', () => {
    const wrong = `import type { Database } from '@marmeon/database/query';
import { countOf, related } from '@marmeon/database/query';
export const none = (db: Database) => db.from('users').select((u) => ({ x: related(u, 'post') }));
export const noList = (db: Database) => db.from('posts').select((p) => ({ x: countOf(p, 'user') }));
`;
    const { output } = emit({ 'cases.ts': CASES, 'wrong.ts': wrong });

    expect(output).toMatch(
      /wrong\.ts\(3,\d+\): error TS2345: Argument of type '"post"' is not assignable to parameter of type '"posts"'/,
    );
    expect(output).toMatch(
      /wrong\.ts\(4,\d+\): error TS2345: Argument of type '"user"' is not assignable to parameter of type 'never'/,
    );
  }, 60_000);

  it('names the column that set() does not take, in a callback too', () => {
    const wrong = `import type { Database } from '@marmeon/database/query';
export const none = (db: Database) => db.update('users').set((u) => ({ name: u.id }));
`;
    const { output } = emit({ 'cases.ts': CASES, 'wrong.ts': wrong });

    expect(output).toMatch(/wrong\.ts\(2,\d+\): error TS\d+:[\s\S]*'name'/);
    expect(output).not.toContain('No overload matches this call');
  }, 60_000);

  it('names what has no public name (control)', () => {
    const { status, output } = emit({ 'cases.ts': CASES, 'control.ts': CONTROL });

    expect(status).not.toBe(0);
    expect(output).toMatch(/TS2883[\s\S]*'Columns'/);
  }, 60_000);
});
