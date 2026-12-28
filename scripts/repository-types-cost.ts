/**
 * What repository classes of `@marmeon/database/query` cost the compiler: the same count as in `query-types-cost.ts`, for one class to a
 * table with what an app writes in it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { countedIn, schema } from './query-types-cost.ts';

const repo = join(import.meta.dirname, '..');

const repository = (i: number) => `
class R${i} extends Repository<'t${i}', App> {
  static table = 't${i}' as const;
  override query() { return super.query().where((t) => t.status.eq('live')); }
  live(name: string | undefined): Promise<{ id: number; name: string }[]> {
    return this.query().whereIf(name, (t, value) => t.name.eq(value)).select((t) => ({ id: t.id, name: t.name })).rows();
  }
  async page(page: number): Promise<{ id: number; title: string | null }[]> {
    return (await this.paginate(this.query().orderBy((t) => t.id).select((t) => ({ id: t.id, title: t.title })), { page })).data;
  }
  async all(): Promise<string[]> {
    const names: string[] = [];
    for await (const rows of this.chunk(100, (query) => query.select((t) => ({ name: t.name })))) names.push(...rows.map((row) => row.name));
    return names;
  }
}
export async function use${i}(r: R${i}): Promise<string | null | undefined> {
  await r.update(1, { name: 'a' });
  await r.delete(2);
  return (await r.find(1))?.title ?? (await r.firstWhere({ name: 'a' }))?.title;
}
`;

/** What `classes` repositories, each with its table, add to a program that has only the schema and the import. */
export async function repositoryTypesCost(directory: string, classes: number): Promise<number> {
  const counts = [];

  for (const written of [classes, 0]) {
    const at = join(directory, String(written));
    const source = relative(at, join(repo, 'packages/database/src')).replaceAll('\\', '/');

    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'schema.ts'), schema(classes, source));
    writeFileSync(
      join(at, 'repositories.ts'),
      [
        `import { Repository } from '${source}/query/index.ts';`,
        `import type { App } from './schema.ts';`,
        `declare module '${source}/types.ts' { interface PrimaryKeys { ${Array.from({ length: classes }, (_, i) => `t${i}: 'id'`).join('; ')} } }`,
        'export type Used = [App, Repository<any, any>];',
        ...Array.from({ length: written }, (_, i) => repository(i)),
      ].join('\n'),
    );
    counts.push(await countedIn(at));
  }

  return counts[0]! - counts[1]!;
}
