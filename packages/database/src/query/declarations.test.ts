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
import { and, coalesce, Connections, Database, databaseOf, exists, not, or, sql } from '@marmeon/database/query';

declare module '@marmeon/database' {
  interface Tables { users: Users; posts: Posts; audits: { id: number } }
  interface TableOwners { users: 'auth'; posts: 'blog'; audits: 'auth' }
  interface ExposedTables { users: true }
  interface Modules { auth: true; blog: true }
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
  written() { return this.#db.run(sql\`delete from posts\`); }
  db() { return this.#db; }
}
export class Mine {
  readonly #db: Database<'blog'>;
  readonly #old: Old<'blog'>;
  constructor(db: Database<'blog'>, old: Old<'blog'>) { this.#db = db; this.#old = old; }
  exposed() { return this.#db.from('users'); }
  own() { return this.#db.from('posts').select((p) => ({ t: p.token.reveal() })); }
  joined() { return this.#db.from({ p: 'posts' }).leftJoin({ u: 'users' }, ({ u, p }) => p.user_id.eq(u.id)); }
  moved() { return databaseOf(this.#old); }
  movedRead() { return databaseOf(this.#old).from('users'); }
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
import { Connections, Database, databaseOf } from '@marmeon/database/query';
export class Only {
  constructor(private_: Database, mine: Database<'blog'>) { this.#db = private_; this.#mine = mine; }
  #db: Database; #mine: Database<'blog'>;
  q() { return this.#db.from('users').select((u) => ({ id: u.id, data: u.data, p: u.password.reveal() })); }
  whole() { return this.#db.from('users'); }
  mine() { return this.#mine.from('users'); }
  join() { return this.#mine.from({ p: 'posts' }).leftJoin({ u: 'users' }, ({ u, p }) => p.user_id.eq(u.id)); }
  root() { return this.#mine; }
}
export const other = (c: Connections) => databaseOf(c, 'reporting');
`;

/** Helpers that take a query. */
const HELPER = `import { coalesce, Database, sql, type Condition, type Expr, type SelectQuery, type SqlExpr, type TableSelectQuery } from '@marmeon/database/query';
import type { Tables } from '@marmeon/database';
export const firstTwo = <Row>(query: SelectQuery<Row>) => query.limit(2).rows();
export const ids = (query: SelectQuery<{ id: number }>) => query;
export const recent = <Row, Sel>(query: TableSelectQuery<Tables, 'users', Row, Sel>) => query.orderBy((u) => u.at, 'desc');
export const upper = (of: Expr<string | null>): SqlExpr<string> => sql<string>\`upper(\${of})\`;
export const orZero = (of: Expr<number | null>) => coalesce(of, 0);
export const isIn = (of: Expr<number>, query: SelectQuery<{ id: number }>): Condition => of.in(query);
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
    app = emit({ 'cases.ts': CASES, 'only.ts': ONLY, 'helper.ts': HELPER });
  }, 60_000);

  it('emits a declaration for every query and database a class can return', () => {
    expect(app.output).toBe('');
    expect(app.status).toBe(0);
    for (const name of ['cases.d.ts', 'only.d.ts']) expect(app.emitted(name), name).not.toMatch(/import\("\.\.?\//);
  });

  it('takes a query in a helper by `SelectQuery` and `TableSelectQuery`', () => {
    expect(app.output).toBe('');
    expect(app.emitted('helper.d.ts')).toMatch(/SelectQuery<[\s\S]*TableSelectQuery</);
  });

  it('names what has no public name (control)', () => {
    const { status, output } = emit({ 'cases.ts': CASES, 'control.ts': CONTROL });

    expect(status).not.toBe(0);
    expect(output).toMatch(/TS2883[\s\S]*'Columns'/);
  }, 60_000);
});
