/** Which relation of the schema a name means. */
import type { Relation } from '../introspection.ts';
import type { SchemaMetadata } from '../metadata.ts';
import { hint, quotedName } from './names.ts';
import type { RelationNode, Source } from './nodes.ts';

export const RELATION_CALLS: Readonly<Record<RelationNode['kind'], string>> = Object.freeze({
  related: 'related',
  'count-of': 'countOf',
  has: 'has',
});

/** `table` is the one `source` reads, `undefined` for a query. */
export function relationIn(
  metadata: SchemaMetadata,
  source: Source,
  table: string | undefined,
  name: string,
  call: string,
  kind: RelationNode['kind'],
): Relation {
  if (table === undefined)
    throw new TypeError(
      `${call} takes the columns of a table, and ${quotedName(source.alias)} is a query, which has no relations: join the table, or ask in that query. The query was not sent.`,
    );
  const known = metadata.relations.get(table) ?? new Map<string, Relation>();
  const found = known.get(name);

  if (!found)
    throw new TypeError(
      `${call} names no relation of the table ${quotedName(table)}, so the query was not sent.${hint(known, name)}${known.size ? ` It has: ${[...known.keys()].join(', ')}.` : ''}`,
    );
  if (kind === 'count-of' && found.kind !== 'hasMany' && found.kind !== 'belongsToMany')
    throw new TypeError(
      `${call} counts the rows of a list, and ${quotedName(name)} of ${quotedName(table)} is one row or none: ask with has(). The query was not sent.`,
    );

  return found;
}
