import type { ColumnKind } from './metadata.ts';

/** How a MySQL key column is compared: by what the driver hands back for it. */
export type KeyClass =
  | 'integer'
  | 'uuid'
  | 'boolean'
  | 'decimal'
  | 'timestamp'
  | 'date'
  | 'text'
  | 'binary'
  | 'number'
  | 'unknown';

const TEXT_TYPE = /^(?:(?:var)?char(?:\(\d+\))?|(?:tiny|medium|long)?text|enum\(.*\)|set\(.*\)|citext)$/;
const BINARY_TYPE = /^(?:bytea|(?:var)?binary(?:\(\d+\))?|(?:tiny|medium|long)?blob)$/;
const NUMBER_TYPE =
  /^(?:double(?: precision)?(?:\(\d+,\s*\d+\))?|float(?:\(\d+(?:,\s*\d+)?\))?|real|year(?:\(\d+\))?)(?: unsigned)?$/;
const DATE_TYPE = /^date$/;

/** The class of a key column from its kind and type, or `undefined` for a type whose values cannot be compared exactly here (`time`, `json`, `bit`, …). */
export function keyClassOf(kind: ColumnKind | undefined, type: string): KeyClass | undefined {
  if (kind === undefined) return 'unknown';
  if (typeof kind === 'object') return 'decimal';
  if (kind === 'integer' || kind === 'uuid' || kind === 'boolean' || kind === 'timestamp') return kind;
  if (kind === 'json') return undefined;
  if (TEXT_TYPE.test(type)) return 'text';
  if (BINARY_TYPE.test(type)) return 'binary';
  if (DATE_TYPE.test(type)) return 'date';

  return NUMBER_TYPE.test(type) ? 'number' : undefined;
}
