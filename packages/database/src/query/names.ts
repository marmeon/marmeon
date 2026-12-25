/** The only names a query may carry into its text: tables and columns of the schema, and aliases and output names that are checked. */
import type { SchemaMetadata } from '../metadata.ts';
import { refusalFold } from '../mysql-names.ts';

const ALIAS = /^[a-z_][a-z0-9_]{0,62}$/i;
const RESERVED = '__marmeon_';
/** Row keys that would change the row object, or that mysql2 refuses. */
const UNUSABLE = new Set(['__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);

/** The columns of a table with their types, the secret ones among them. */
export function tableOf(metadata: SchemaMetadata, table: string): ReadonlyMap<string, string> {
  // `types`, not `columns`: that one leaves out the secret columns, which must be found to be told apart from unknown ones.
  const columns = metadata.types.get(table);

  if (columns) return columns;

  throw new TypeError(
    `There is no table ${quotedName(table)} in the schema, so the query was not sent.${hint(metadata.types, table)}`,
  );
}

export function columnTypeName(metadata: SchemaMetadata, table: string, column: string): string {
  const columns = tableOf(metadata, table);
  const type = columns.get(column);

  if (type !== undefined) return type;

  throw new TypeError(
    `The table ${quotedName(table)} has no column ${quotedName(column)}, so the query was not sent.${hint(columns, column)}`,
  );
}

/** Folded further than any database folds, so it only ever refuses more. */
export const foldAlias: (alias: string) => string = refusalFold;

export function checkAlias(alias: string): void {
  if (ALIAS.test(alias) && !isReserved(alias) && alias !== '__proto__') return;

  throw new TypeError(
    `${quotedName(alias)} cannot be an alias: use ASCII letters, digits and _, at most 63 characters, starting with a letter or _. "__proto__" and names that start with "__marmeon_" are reserved.`,
  );
}

export function checkOutputName(name: string): void {
  const reason =
    name === ''
      ? 'it is empty'
      : Buffer.byteLength(name) > 63
        ? 'it is longer than 63 bytes'
        : !name.isWellFormed()
          ? 'it holds a character the databases cannot store'
          : // MySQL strips some control characters from an alias and returns `?` above U+FFFF: two names would be one key.
            [...name].some(isRewritten)
            ? 'it holds a control character or a character above U+FFFF'
            : // MySQL drops leading white space from an alias, so the key of the row would differ.
              name !== name.trim()
              ? 'it begins or ends with white space'
              : isReserved(name) || UNUSABLE.has(name)
                ? 'the name is reserved'
                : undefined;

  if (reason) throw new TypeError(`${quotedName(name)} cannot be the name of a selected value: ${reason}.`);
}

/** In any letter case: a database may read both as one name. */
const isReserved = (name: string) => name.toLowerCase().startsWith(RESERVED);

const isRewritten = (character: string) => {
  const point = character.codePointAt(0)!;

  return point < 0x20 || point === 0x7f || point > 0xffff;
};

/** A name for a message, without a control character in it: `JSON.stringify` leaves U+007F to U+009F as they are. */
export const quotedName = (name: string): string =>
  JSON.stringify(name).replace(/\p{Cc}/gu, (control) => `\\u${control.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** What a message adds where the name exists in another letter case. */
export function hint(known: ReadonlyMap<string, unknown>, name: string): string {
  const folded = refusalFold(name);
  const other = [...known.keys()].find((candidate) => refusalFold(candidate) === folded);

  return other === undefined ? '' : ` Did you mean ${quotedName(other)}? Names are matched exactly, also in their case.`;
}
