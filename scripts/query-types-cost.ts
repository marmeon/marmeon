/**
 * What the types of `@marmeon/database/query` cost the compiler: a schema and queries over it are generated, `tsc` checks them, and its
 * count of type instantiations is compared with a ceiling (`query-types-cost.test.ts`). A count and not a time: it is the same on
 * every machine for one version of TypeScript.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

const repo = join(import.meta.dirname, '..');

/**
 * Where the queries start: a `Database` over the app's tables as they are, `databaseOf(connections)`, which reads them through
 * `ReadsOf`, or the databases of the modules.
 */
export type Root = 'app' | 'connections' | 'modules';

const MODULES = 10;
/** Each module owns a tenth of the tables and exposes one of them, so it reads its own and one of each other module. */
const owned = (tables: number) => tables / MODULES;
const exposed = (tables: number, module: number) => module * owned(tables) + 1;
const visibleTo = (tables: number, module: number): number[] =>
  Array.from({ length: tables }, (_, i) => i).filter((i) => Math.floor(i / owned(tables)) === module || i % owned(tables) === 1);

/** A schema of `tables` tables as apps have them: a generated id, foreign keys and their relations, nullable text, times; every tenth has a secret. */
export function schema(tables: number, source: string): string {
  const names = Array.from({ length: tables }, (_, i) => i);
  const table = (i: number) =>
    `export interface T${i} { id: Generated<number>; parent_id: number; owner_id: number | null; name: string; title: string | null; ` +
    `body_${i}: string | null; status: 'draft' | 'live'; views: Generated<number>; price: number; ` +
    `${i % 10 === 0 ? 'token: Secret<string>' : 'note: string | null'}; created_at: Generated<Timestamp>; updated_at: Timestamp | null }`;
  // To the table itself, which every root that sees it can load, and to the next one of the module.
  const next = (i: number) => (i % owned(tables) === owned(tables) - 1 ? i - owned(tables) + 1 : i + 1);
  const relations = (i: number) =>
    `t${i}: { children: { kind: 'hasMany'; table: 't${i}'; foreignKey: 'parent_id'; localKey: 'id'; targetKey: 'parent_id' }; ` +
    `parent: { kind: 'belongsTo'; table: 't${i}'; foreignKey: 'parent_id'; localKey: 'parent_id'; targetKey: 'id'; nullable: false }; ` +
    `owner: { kind: 'belongsTo'; table: 't${next(i)}'; foreignKey: 'owner_id'; localKey: 'owner_id'; targetKey: 'id'; nullable: true } }`;

  return [
    `import type { Generated, Secret, Timestamp } from '${source}/index.ts';`,
    ...names.map(table),
    `export interface App { ${names.map((i) => `t${i}: T${i}`).join('; ')} }`,
    `export interface Owners { ${names.map((i) => `t${i}: 'm${Math.floor(i / owned(tables))}'`).join('; ')} }`,
    `export interface Exposed { ${Array.from({ length: MODULES }, (_, m) => `t${exposed(tables, m)}: true`).join('; ')} }`,
    `declare module '${source}/types.ts' { interface Relations { ${names.map(relations).join('; ')} } }`,
    '',
  ].join('\n');
}

/** The kinds of query in turn, each with the row it has to give, so the compiler works out every row. `own` is a table the root may write. */
const KINDS: readonly ((x: number, y: number, z: number, own: number) => readonly [row: string, query: string])[] = [
  (x) => [
    `{ id: number; name: string; title: string | null }`,
    `db.from('t${x}').where((t) => t.id.eq(1)).select((t) => ({ id: t.id, name: t.name, title: t.title }))`,
  ],
  (x, y) => [
    `{ id: number; author: string; title: string | null; views: number }`,
    `db.from({ a: 't${x}' }).innerJoin({ b: 't${y}' }, ({ a, b }) => b.parent_id.eq(a.id)).where(({ b }) => b.status.eq('live'))` +
      `.orderBy(({ b }) => b.views, 'desc').select(({ a, b }) => ({ id: a.id, author: a.name, title: b.title, views: b.views })).limit(10)`,
  ],
  (x, y, z) => [
    `{ id: number; child: string | null; price: number | null; text: string | null }`,
    `db.from({ a: 't${x}' }).leftJoin({ b: 't${y}' }, ({ a, b }) => b.parent_id.eq(a.id)).leftJoin({ c: 't${z}' }, ({ b, c }) => c.parent_id.eq(b.id))` +
      `.where(({ a }) => a.price.gt(5)).select(({ a, b, c }) => ({ id: a.id, child: b.name, price: c.price, text: c.body_${z} }))`,
  ],
  (x) => [
    `{ id: number; name: string; status: 'draft' | 'live'; created_at: string; updated_at: string | null }`,
    `db.from('t${x}').whereIf(text, (t, name) => t.name.contains(name)).where((t) => t.status.in(['draft', 'live'])).orderBy((t) => t.updated_at, 'desc', { nulls: 'last' })`,
  ],
  (x, y) => [
    `{ id: number; name: string; children: number; most: number; last: string | null }`,
    `db.from({ a: 't${x}' }).innerJoin({ b: 't${y}' }, ({ a, b }) => b.parent_id.eq(a.id)).groupBy(({ a }) => [a.id, a.name])` +
      `.having((_, fn) => fn.count().gt(1)).orderBy((_, fn) => fn.count(), 'desc')` +
      `.select(({ a, b }, fn) => ({ id: a.id, name: a.name, children: fn.count(), most: fn.max(b.views), last: fn.max(b.updated_at) }))`,
  ],
  (x, y) => [
    `{ name: string; children: number; views: number | null }`,
    `db.from({ a: 't${x}' }).leftJoin({ s: db.from({ b: 't${y}' }).groupBy(({ b }) => b.parent_id).select(({ b }, fn) => ({ parent: b.parent_id, n: fn.count(), views: fn.sum(b.views) })) }, ` +
      `({ a, s }) => s.parent.eq(a.id)).select(({ a, s }) => ({ name: a.name, children: coalesce(s.n, 0), views: s.views }))`,
  ],
  (x, y, z) => [
    `{ id: number; latest: string | null; loud: string }`,
    `db.from({ a: 't${x}' }).where(({ a }) => or(exists(db.from('t${y}').where((b) => b.parent_id.eq(a.id))), a.id.in(db.from('t${z}').select((c) => ({ id: c.parent_id })))))` +
      `.select(({ a }) => ({ id: a.id, latest: db.from('t${y}').where((b) => b.parent_id.eq(a.id)).select((b) => ({ at: b.created_at })).limit(1).asValue(), loud: sql<string>\`upper(\${a.name})\` }))`,
  ],
  (x) => [
    `{ id: number; parent: { name: string }; children: { id: number; inner: { title: string | null; created_at: string }[] }[] }`,
    `db.from('t${x}').select((t) => ({ id: t.id, parent: related(t, 'parent', (of) => of.select((p) => ({ name: p.name }))), ` +
      `children: related(t, 'children', (list) => list.where((c) => c.views.gt(1)).orderBy((c) => c.created_at, 'desc').limit(5)` +
      `.select((c) => ({ id: c.id, inner: related(c, 'children', (inner) => inner.select((i) => ({ title: i.title, created_at: i.created_at }))) }))) }))`,
  ],
  (x) => [
    `{ id: number; parent_id: number; owner_id: number | null; name: string; title: string | null; body_${x}: string | null; ` +
      `status: 'draft' | 'live'; views: number; price: number; ${x % 10 === 0 ? '' : 'note: string | null; '}updated_at: string | null; n: number }`,
    `db.from('t${x}').where((t) => has(t, 'children', (list) => list.where((c) => c.status.eq('live')))).orderBy((t) => countOf(t, 'children'), 'desc')` +
      `.select((t) => ({ ...all(t, { except: ['created_at'] }), n: countOf(t, 'children') }))`,
  ],
  (x, y, z) => [
    `{ id: number; list: { id: number; title: string | null }[]; last: { at: string } | null }`,
    `db.from({ a: 't${x}' }).select(({ a }) => ({ id: a.id, list: many(db.from({ b: 't${y}' }).where(({ b }) => b.parent_id.eq(a.id)).select(({ b }) => ({ id: b.id, title: b.title }))), ` +
      `last: one(db.from('t${z}').where((c) => c.parent_id.eq(a.id)).orderBy((c) => c.id, 'desc').select((c) => ({ at: c.created_at }))) }))`,
  ],
  (x, y) => [
    `{ id: number; name: string; at: string }`,
    `db.from('t${x}').where((t) => t.status.eq('live')).select((t) => ({ id: t.id, name: t.name, at: t.created_at }))` +
      `.union((db) => db.from({ b: 't${y}' }).where(({ b }) => b.views.gt(1)).select(({ b }) => ({ at: b.created_at, name: b.name, id: b.id }))).orderBy((r) => r.at, 'desc').limit(10)`,
  ],
  (x, y, z) => [
    `({ kind: 'a'; id: number; title: string | null; price: null } | { kind: 'b'; id: number; title: null; price: number } | { kind: 'c'; id: number; title: null; price: null })`,
    `db.from('t${x}').select((t) => ({ kind: constant('a'), id: t.id, title: t.title, price: constant(null) }))` +
      `.unionAll((db) => db.from('t${y}').select((t) => ({ kind: constant('b'), id: t.id, title: constant(null), price: t.price })))` +
      `.unionAll((db) => db.from('t${z}').select((t) => ({ kind: constant('c'), id: t.id, title: constant(null), price: constant(null) })))`,
  ],
  (_x, _y, _z, own) => [
    `{ id: number; name: string; created_at: string }`,
    `db.insertInto('t${own}').values([{ parent_id: 1, name: 'a', status: 'draft', price: 5 }, { parent_id: 1, name: 'b', status: 'live', price: 5, title: null, updated_at: new Date() }])` +
      `.returning((t) => ({ id: t.id, name: t.name, created_at: t.created_at }))`,
  ],
  (_x, _y, _z, own) => [
    `{ id: number; views: number; title: string | null }`,
    `db.insertInto('t${own}').values({ parent_id: 1, name: 'a', status: 'draft', price: 5, views: 1, title: null }).onConflict((t) => t.name)` +
      `.doUpdate((t, excluded) => ({ views: sql<number>\`\${t.views} + \${excluded.views}\`, title: coalesce(excluded.title, t.name), updated_at: excluded.updated_at }))` +
      `.returning((t) => ({ id: t.id, views: t.views, title: t.title }))`,
  ],
  (_x, y, _z, own) => [
    `{ id: number; views: number }`,
    `db.update('t${own}').set((t) => ({ views: sql<number>\`\${t.views} + 1\`, title: t.name, owner_id: db.from('t${y}').select((b, fn) => ({ n: fn.max(b.id) })).asValue() }))` +
      `.where((t) => t.id.eq(1)).returning((t) => ({ id: t.id, views: t.views }))`,
  ],
  (_x, y, _z, own) => [
    `{ id: number }`,
    `db.deleteFrom('t${own}').where((t) => t.status.eq('draft')).where((t) => not(exists(db.from('t${y}').where((b) => b.parent_id.eq(t.id))))).returning((t) => ({ id: t.id }))`,
  ],
  (x, y) => [
    `{ id: number; title: string | null; at: string }`,
    `({ rows: async () => (await cursorPaginate(db.from({ a: 't${x}' }).innerJoin({ b: 't${y}' }, ({ a, b }) => b.parent_id.eq(a.id))` +
      `.select(({ a, b }) => ({ id: b.id, title: a.title, at: b.created_at })), { column: ['at', 'title'], encrypter })).data })`,
  ],
  (x) => [
    `{ id: number; name: string }`,
    `({ rows: async () => (await paginate(db, db.from('t${x}').orderBy((t) => t.id).select((t) => ({ id: t.id, name: t.name })), { page: 1 })).data })`,
  ],
  (x, y) => [
    `{ id: number; name: string; at: string | null; n: number | null }`,
    `db.cte('recent', (db) => db.from({ b: 't${y}' }).groupBy(({ b }) => b.parent_id).select(({ b }, fn) => ({ parent: b.parent_id, at: fn.max(b.created_at), n: fn.count() })))` +
      `.cte('some', (db) => db.from('recent').where((r) => r.n.gt(1))).from({ a: 't${x}' }).leftJoin({ s: 'some' }, ({ a, s }) => s.parent.eq(a.id))` +
      `.select(({ a, s }) => ({ id: a.id, name: a.name, at: s.at, n: s.n }))`,
  ],
  (x) => [
    `{ id: number; name: string; depth: number }`,
    `db.recursiveCte('tree', { start: (db) => db.from('t${x}').where((t) => t.id.eq(1)).select((t) => ({ id: t.id, name: t.name })), ` +
      `next: (db) => db.from({ t: 'tree' }).innerJoin({ c: 't${x}' }, ({ t, c }) => c.parent_id.eq(t.id)).select(({ c }) => ({ id: c.id, name: c.name })), maxDepth: 9 })` +
      `.from('tree').orderBy((t) => t.depth)`,
  ],
];

/** The lines that declare `db` in a file of queries, and what the schema adds for them. */
function declared(root: Root, source: string, module: number): string[] {
  if (root === 'app')
    return [
      `import type { QueryRoot } from '${source}/query/database.ts';`,
      `import type { App } from './schema.ts';`,
      'declare const db: QueryRoot<App, App>;',
    ];
  if (root === 'connections')
    return [
      `import type { Connections } from '${source}/connections.ts';`,
      `import { databaseOf } from '${source}/query/database.ts';`,
      `import type { App } from './schema.ts';`,
      'declare const connections: Connections;',
      // Named as for any connection; `Tables` of this program stays empty, so `ReadsOf` has each column to work out.
      'const db = databaseOf<App>(connections);',
    ];

  return [
    `import { databaseOf } from '${source}/query/database.ts';`,
    `import type { ModuleDatabase } from '${source}/types.ts';`,
    `import type { App, Exposed, Owners } from './schema.ts';`,
    `declare const handle: ModuleDatabase<App, Owners, Exposed, 'm${module}'>;`,
    'const db = databaseOf(handle);',
  ];
}

/** The instantiations `tsc` counts for `queries` queries over `tables` tables, written to `directory` (inside the checkout). */
async function instantiations(directory: string, tables: number, queries: number, root: Root): Promise<number> {
  const source = relative(directory, join(repo, 'packages/database/src')).replaceAll('\\', '/');
  // One file for each module, so that each has its own `db`; otherwise files of 25 queries.
  const files = root === 'modules' ? MODULES : 20;
  const perFile = root === 'modules' ? 50 : 25;

  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'schema.ts'), schema(tables, source));
  for (let file = 0; file < files; file++) {
    const lines = [
      ...declared(root, source, file),
      `import { all, coalesce, constant, countOf, cursorPaginate, exists, has, many, not, one, or, paginate, related, sql, type CursorEncrypter } from '${source}/query/index.ts';`,
      'declare const text: string | undefined;',
      'declare const encrypter: CursorEncrypter;',
      'void [db, text, encrypter, all, coalesce, constant, countOf, cursorPaginate, exists, has, many, not, one, or, paginate, related, sql];',
    ];
    const every = Array.from({ length: tables }, (_, i) => i);
    const read = root === 'modules' ? visibleTo(tables, file) : every;
    // Without those that have a secret, which an insert would have to name.
    const written = every.filter((i) => i % 10 !== 0 && (root !== 'modules' || Math.floor(i / owned(tables)) === file));

    for (let i = file * perFile; i < Math.min((file + 1) * perFile, queries); i++) {
      // Steps that share no factor with the number of tables a root reads, so the queries spread over all of them.
      const [x, y, z] = [i * 7, i * 11 + 1, i * 13 + 2].map((step) => read[step % read.length]!);
      const [row, query] = KINDS[i % KINDS.length]!(x!, y!, z!, written[(i * 7) % written.length]!);

      lines.push(`export const q${i}: Promise<${row}[]> = ${query}.rows();`);
    }

    writeFileSync(join(directory, `q${file}.ts`), `${lines.join('\n')}\n`);
  }

  return countedIn(directory);
}

/** The instantiations `tsc` counts for the files of `directory`, which is inside the checkout. */
export async function countedIn(directory: string): Promise<number> {
  writeFileSync(
    join(directory, 'tsconfig.json'),
    JSON.stringify({
      extends: `${relative(directory, repo).replaceAll('\\', '/')}/tsconfig.base.json`,
      include: ['*.ts'],
      exclude: [],
      compilerOptions: { noEmit: true },
    }),
  );
  const { stdout } = await promisify(execFile)(
    join(repo, 'node_modules/.bin/tsc'),
    ['-p', directory, '--singleThreaded', '--extendedDiagnostics'],
    { encoding: 'utf8' },
  ).catch((error: { stdout?: string; stderr?: string }) => {
    throw new Error(`tsc did not check the generated queries:\n${error.stdout}${error.stderr}`);
  });
  const counted = /^Instantiations:\s+(\d+)$/m.exec(stdout);

  if (!counted) throw new Error(`tsc did not count the instantiations:\n${stdout}`);

  return Number(counted[1]);
}

/** At most three compilers at once, and none is left running when one of them fails. */
async function atMostThree(jobs: readonly (() => Promise<void>)[]): Promise<void> {
  const rest = [...jobs];
  const workers = Array.from({ length: 3 }, async () => {
    for (let job = rest.shift(); job; job = rest.shift()) await job();
  });
  const failed = (await Promise.allSettled(workers)).find((worker) => worker.status === 'rejected');

  if (failed) throw failed.reason;
}

/** What the queries add, for each root, to a program that has only the schema and the imports. */
export async function queryTypesCost(directory: string, tables: number, queries: number): Promise<Record<Root, number>> {
  const cost: Record<Root, number> = { app: 0, connections: 0, modules: 0 };

  // Added after the wait: `+= await` would read the sum before it, and the other count of this root would be lost.
  const count = async (root: Root, part: 'queries' | 'empty', asked: number, sign: 1 | -1) => {
    const counted = await instantiations(join(directory, root, part), tables, asked, root);

    cost[root] += sign * counted;
  };

  await atMostThree(
    (Object.keys(cost) as Root[]).flatMap((root) => [
      () => count(root, 'queries', queries, 1),
      () => count(root, 'empty', 0, -1),
    ]),
  );

  return cost;
}
