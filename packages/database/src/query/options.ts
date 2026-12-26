/** What a method that runs or locks a query takes beside its rows, read once and checked: a JavaScript caller passes anything. */
import { InvalidCursorError } from '../pagination.ts';
import { quotedName } from './names.ts';
import type { Lock } from './nodes.ts';

/** How one call runs. See `docs/query-builder.md#stopping-a-query`. */
export interface RunOptions {
  /**
   * Its abort ends the wait for the answer. A statement that was sent already may still be carried out, and SQLite, which runs one
   * without a break, gives its result.
   */
  readonly signal?: AbortSignal | undefined;
}

/** What a lock does about rows that another transaction holds: without an option it waits. */
export type LockOptions =
  | {
      /** Leaves those rows out of the answer. */
      readonly skipLocked?: boolean | undefined;
      readonly noWait?: false | undefined;
    }
  | {
      readonly skipLocked?: false | undefined;
      /** Fails at once. */
      readonly noWait?: boolean | undefined;
    };

/** The options, where they are a plain object without a key that is not known: a misspelled one would be lost without a word. */
function plain(given: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
  if (given === undefined) return {};
  if (typeof given !== 'object' || given === null) return undefined;
  const prototype: unknown = Object.getPrototypeOf(given);

  if (prototype !== Object.prototype && prototype !== null) return undefined;

  return Reflect.ownKeys(given).every((key) => typeof key === 'string' && keys.includes(key))
    ? { ...(given as Record<string, unknown>) }
    : undefined;
}

/** The options of `cursorPaginate()`, checked. `paginate()` is lenient instead: it gets a whole `ctx.query`. */
export function cursorOptionsOf(given: unknown): Readonly<Record<string, unknown>> {
  const keys = ['column', 'cursor', 'perPage', 'direction', 'key', 'name', 'encrypter'];
  const options = plain(given, keys);
  const refuse = (what: string): never => {
    throw new TypeError(`cursorPaginate() takes ${what}. The query was not sent.`);
  };
  const text = (value: unknown) => typeof value === 'string';

  if (given === undefined || !options) {
    // The key alone: a value may come from the visitor.
    const unknown = Reflect.ownKeys(Object(given)).find((key) => !keys.includes(key as string));
    const named = unknown === undefined ? '' : `, such as ${quotedName(String(unknown))}`;

    return refuse(`its options as { column, encrypter, … }, without a key that it does not know${named}`);
  }

  const { column, encrypter, key, name, cursor } = options;

  if (!(text(column) || (Array.isArray(column) && column.length > 0 && column.every(text))))
    refuse('column as the name of a selected value, or a list of them');
  const { encrypt, decrypt } = (encrypter ?? {}) as Record<string, unknown>;

  if (typeof encrypt !== 'function' || typeof decrypt !== 'function') refuse('an encrypter with encrypt() and decrypt()');
  if (key !== undefined && !text(key)) refuse('key as a text');
  if (name !== undefined && !text(name)) refuse('name as a text');
  // It comes from the visitor: one that is no text is not of the list.
  if (cursor !== undefined && cursor !== null && !text(cursor)) throw new InvalidCursorError();

  return options;
}

export function signalOf(given: unknown, method: string): AbortSignal | undefined {
  const options = plain(given, ['signal']);

  if (options && (options.signal === undefined || options.signal instanceof AbortSignal)) return options.signal;
  throw new TypeError(`${method}() takes its options as { signal }, with an AbortSignal. The query was not sent.`);
}

export function lockOf(strength: Lock['strength'], given: unknown): Lock {
  const method = strength === 'update' ? 'forUpdate' : 'forShare';
  const options = plain(given, ['skipLocked', 'noWait']);
  const known = (value: unknown): value is boolean | undefined => value === undefined || typeof value === 'boolean';

  if (!options || !known(options.skipLocked) || !known(options.noWait))
    throw new TypeError(`${method}() takes its options as { skipLocked: true } or { noWait: true }.`);
  if (options.skipLocked && options.noWait)
    throw new TypeError(
      `${method}() takes skipLocked or noWait, not both: the one leaves out rows that are locked, the other fails for them.`,
    );

  return Object.freeze({ strength, wait: options.skipLocked ? 'skip locked' : options.noWait ? 'nowait' : 'wait' });
}
