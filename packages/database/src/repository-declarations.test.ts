import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { workspaceTempDir } from '../../../scripts/test/temp-dir.js';

// An app that emits declarations has to name what its repositories return, by the package's name. The cases are text, not files of this
// package: they augment `Tables`, and by a relative path every type could be named.

const repository = join(import.meta.dirname, '../../..');
const database = join(import.meta.dirname, '..');

const CASES = `import { Repository, type Connections, type Generated, type Secret, type Tables, type Timestamp, type Transaction } from '@marmeon/database';

declare module '@marmeon/database' {
  interface Tables { users: Users; posts: Posts }
  interface PrimaryKeys { users: 'id'; posts: 'id' }
  interface Relations {
    users: { posts: { kind: 'hasMany'; table: 'posts'; foreignKey: 'user_id'; localKey: 'id'; targetKey: 'user_id' } };
    posts: { user: { kind: 'belongsTo'; table: 'users'; foreignKey: 'user_id'; localKey: 'user_id'; targetKey: 'id'; nullable: false } };
  }
}
export interface Users { id: Generated<number>; name: string; password: Secret<string>; deleted_at: Timestamp | null }
export interface Posts { id: Generated<number>; user_id: number; title: string }

export class UserRepository extends Repository<'users'> {
  static table = 'users' as const;
  override query() { return super.query().where('users.name', '!=', ''); }
  byName(name: string) { return this.findBy('name', name); }
  withPosts(id: number) { return this.findOrFail(id, { with: ['posts'] }); }
  posts(id: number) { return this.relation(id, 'posts'); }
  add(name: string) { return this.tryInsert({ name, password: 'x' }); }
  rename(id: number, name: string) { return this.tryUpdate(id, { name }); }
  import(names: string[]) { return this.tryInsertMany(names.map((name) => ({ name, password: 'x' })), { returning: ['id'] }); }
  batches() { return this.chunk(100, (query) => query.withCount('posts')); }
  page() { return this.paginate(this.query().selectAll().orderBy('id')); }
  both(id: number) { return this.transaction(async (users) => ({ user: await users.find(id), all: await users.count() })); }
  connection() { return this.db; }
}
/** An app's own base class. */
export abstract class TeamRepository<T extends 'users' | 'posts'> extends Repository<T> {
  read(id: number) { return this.exists(id as never); }
}
export class PostRepository extends TeamRepository<'posts'> {
  static table = 'posts' as const;
}
export const users = (connections: Connections) => new UserRepository(connections);
export const within = (repository: UserRepository, trx: Transaction<Tables>) => repository.using(trx);
export const inTransaction = (repository: UserRepository) => repository.transaction(async (users) => users);
export const both = (connections: Connections) => ({ users: new UserRepository(connections), posts: new PostRepository(connections) });
export const anyOf = (connections: Connections, one: boolean) => (one ? new UserRepository(connections) : new PostRepository(connections));
export const classes = [UserRepository, PostRepository];
export const finders = (repository: UserRepository) => ({ find: repository.find, count: repository.count, open: repository.query });
export const names = (repository: UserRepository) => Object.keys(repository) as (keyof typeof repository)[];
export const mocked = <K extends keyof UserRepository>(name: K, repository: UserRepository) => repository[name];
export const picked = (repository: UserRepository) => pick(repository);
declare function pick<R>(repository: R): { [K in keyof R]: R[K] };
`;

/** A class expression with a protected member has no declaration. */
const CONTROL = `import { Repository } from '@marmeon/database';
export const anonymous = () => class extends Repository<'users'> { static table = 'users' as const; };
`;

function emit(files: Record<string, string>) {
  const root = workspaceTempDir('marmeon-repository-declarations-');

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

describe('a repository in the declarations an app emits', () => {
  let app: ReturnType<typeof emit>;

  beforeAll(() => {
    app = emit({ 'cases.ts': CASES });
  }, 60_000);

  it('is named by the class of the app, and nothing of the package behind it', () => {
    expect(app.output).toBe('');
    expect(app.status).toBe(0);
    const text = app.emitted('cases.d.ts');

    expect(text).toContain("export declare class UserRepository extends Repository<'users'>");
    expect(text).not.toMatch(/import\("\.\.?\/|RepositoryBase|READ_ROWS|CONNECTION|KEY_COLUMN/);
  });

  it('refuses a class expression, whose protected members have no declaration (control)', () => {
    const { status, output } = emit({ 'cases.ts': CASES, 'control.ts': CONTROL });

    expect(status).not.toBe(0);
    expect(output).toMatch(/control\.ts.*TS4094/);
  }, 60_000);
});
