/** How the key columns of a relation are matched. Both query builders of the package write a relation, and both match it so. */
import { withCode } from '@marmeon/core/internal';
import type { Relation } from './introspection.ts';
import type { SchemaMetadata } from './metadata.ts';
import { keyClassOf } from './mysql-key-class.ts';
import { UnsupportedDriverError } from './supported-driver.ts';

type Keys = Pick<SchemaMetadata, 'kinds' | 'types'>;

/**
 * MySQL: the texts around a key column that is compared code point for code point, whatever its character set and collation. Without
 * PAD, so `'a'` is not `'a '`.
 */
export const EXACT_KEY = ['convert(', ' using utf8mb4) collate utf8mb4_0900_bin'] as const;

/**
 * MySQL compares a number with text as numbers (`'5abc' = 5`), so a relation whose two key columns are of different classes would attach
 * rows of another owner. Both columns must have a known class and the same one (a boolean is a `tinyint`, so it joins an integer); what
 * Marmeon cannot classify is refused, not guessed. Returns, for each pair of columns, whether they are text (a collation compares them
 * loosely) and so have to be compared code point for code point too.
 * @internal
 */
export function joinKeys(relation: Relation, outer: { readonly table?: string }, metadata: Keys, label: string): boolean[] {
  const classOf = (table: string, column: string) => {
    const found = keyClassOf(metadata.kinds.get(table)?.get(column), metadata.types.get(table)?.get(column) ?? '');

    return found === 'unknown' ? undefined : found === 'boolean' ? 'integer' : found;
  };
  const pairs: [[string, string], [string, string]][] =
    relation.kind === 'belongsToMany'
      ? [
          [
            [relation.pivot!, relation.foreignKey],
            [outer.table!, relation.localKey],
          ],
          [
            [relation.pivot!, relation.relatedKey!],
            [relation.table, relation.targetKey],
          ],
        ]
      : [
          [
            [relation.table, relation.targetKey],
            [outer.table!, relation.localKey],
          ],
        ];

  return pairs.map(([left, right]) => {
    const [a, b] = [classOf(...left), classOf(...right)];

    if (a === undefined || a !== b) {
      throw new UnsupportedDriverError(
        withCode(
          'D29',
          `${label} joins ${left.join('.')} to ${right.join('.')} on MySQL, and Marmeon cannot tell that they hold the same kind of key (${a ?? 'unknown'} and ${b ?? 'unknown'}): ` +
            'MySQL compares a number with text as numbers, so the join could attach the rows of another owner. Give both columns the same type.',
        ),
      );
    }

    return a === 'text' || a === 'uuid';
  });
}
