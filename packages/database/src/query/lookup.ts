/**
 * What a repository adds to its query for a read of its own: the values a row is looked up by, and columns for a comparison in
 * JavaScript. It is no part of the tree, so an app cannot write it: here alone a value is bound as it was given, whatever the class of
 * its column, and a secret key is compared without being asked for.
 */
import type { RowCondition } from '../repository-base.ts';
import type { Dialect } from './dialects.ts';

export interface Lookup {
  /** All of them hold, beside the whole condition of the query. */
  readonly where?: readonly LookupCondition[];
  /** Columns read under an alias, next to the row. */
  readonly keys?: readonly { readonly column: string; readonly alias: string }[];
}

type Decimal = NonNullable<Extract<RowCondition, { readonly equals: unknown }>['decimal']>;
/** One of the forms a value may be stored in. */
export interface LookupForm {
  readonly value: unknown;
  readonly decimal?: Decimal | undefined;
}
export type LookupCondition =
  | RowCondition
  | { readonly column: string; readonly forms: readonly LookupForm[] }
  /** Every row but those that hold it: one with NULL there is kept. */
  | { readonly column: string; readonly except: unknown };

/** The text of one condition. `column` writes a column of the table, `bind` a placeholder: both in the order they stand in the text. */
export function lookedUp(
  condition: LookupCondition,
  column: (name: string) => string,
  bind: (value: unknown) => string,
  dialect: Dialect,
  /** The column holds JSON and the condition may compare it: the value goes to the driver as the app passed it. */
  document: boolean,
): string {
  const {
    column: name,
    isNull,
    equals,
    decimal,
    bytes,
    forms,
    except,
    json,
    ...rest
  } = condition as { readonly column: string } & Partial<Omit<Extract<RowCondition, { readonly equals: unknown }>, 'isNull'>> & {
      readonly isNull?: true;
      readonly forms?: readonly LookupForm[];
      readonly except?: unknown;
    };
  const given = (value: unknown, cast?: Decimal) => {
    const placeholder = bind(document ? documentOf(value) : valueOf(value, dialect));

    return cast ? `cast(${placeholder} as decimal(${digits(cast.precision)}, ${digits(cast.scale)}))` : placeholder;
  };

  rest satisfies Record<string, never>;
  // The caller has turned `json` into `document`.
  void json;
  if (Object.keys(rest).length) throw new TypeError(UNKNOWN);
  if (isNull === true) return `${column(name)} is null`;
  if (forms) return `${column(name)} in (${forms.map((form) => given(form.value, form.decimal)).join(', ')})`;
  if (Object.hasOwn(condition, 'except')) return `(${column(name)} <> ${given(except)} or ${column(name)} is null)`;
  if (!Object.hasOwn(condition, 'equals')) throw new TypeError(UNKNOWN);
  // The column is judged before the value: a JSON column says what it holds, whatever it was compared with.
  const left = column(name);
  // The other class writes a list as a row value, `= (?, ?)`, which the database takes or refuses: a JSON column gives the same answer.
  const compared = document && Array.isArray(equals) ? `(${equals.map((one) => given(one)).join(', ')})` : given(equals, decimal);
  const plain = `${left} = ${compared}`;

  // The plain comparison stays for the index. The one on bytes makes it exact, whatever the character set and the collation.
  return bytes ? `${plain} and cast(convert(${column(name)} using utf8mb4) as binary) = cast(${given(equals)} as binary)` : plain;
}

const UNKNOWN = 'A repository looks a row up by a condition this renderer does not know, so the query was not sent.';

/** They become text of the statement. */
function digits(count: number): number {
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError(UNKNOWN);

  return count;
}

/** Whether a column can hold the value at all: a list or an object of a request is none. */
export const isColumnValue = (value: unknown): boolean =>
  value === null ||
  ['string', 'number', 'bigint', 'boolean'].includes(typeof value) ||
  (value instanceof Date && !Number.isNaN(value.getTime())) ||
  value instanceof Uint8Array;

// Never the value itself in a message: it can be a secret key.
const refuse = (value: unknown): never => {
  throw new TypeError(
    `A row is looked up by text, a number, a bigint, true, false, a Date, bytes or null, and this value is ${value === undefined ? 'undefined' : 'something else'}, so the query was not sent.`,
  );
};

/** What a JSON column is compared with: what the other class sends, but never a part of a query. */
function documentOf(value: unknown): unknown {
  if (
    value === undefined ||
    typeof value === 'symbol' ||
    typeof value === 'function' ||
    typeof (value as { toOperationNode?: unknown } | null)?.toOperationNode === 'function'
  )
    refuse(value);

  return value;
}

function valueOf(value: unknown, dialect: Dialect): unknown {
  if (!isColumnValue(value)) refuse(value);
  if (value instanceof Date) return dialect.time(new Date(value.getTime()));

  return value instanceof Uint8Array ? new Uint8Array(value) : value;
}
