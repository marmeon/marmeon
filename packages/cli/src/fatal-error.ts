import { writeSync } from 'node:fs';
import { types } from 'node:util';
import { Redactor } from '@marmeon/core';
import { describeError, isThrown, messageOf, shownFor, stackOf, thrownName } from '@marmeon/core/internal';
import { terminalText } from './output.ts';

// How far the causes and the errors of an aggregate are followed, and how many of them are written at most.
const MAX_DEPTH = 5;
const MAX_ERRORS = 20;
/** Written for an object in a field, and once for what lies past the limits. */
const OMITTED = '[…]';
const CUT = '…';

/** The parts of an error that are never among its fields: the stack names the message, and a cause is written after its error. */
const OWN_PARTS: ReadonlySet<string> = new Set(['stack', 'message', 'cause']);

const isError = (value: unknown): value is Error => types.isNativeError(value) || isThrown(value, Error);

/** The property `key` of `owner`, `undefined` where it cannot be read. */
function read(owner: object, key: string): unknown {
  try {
    return (owner as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Whether the field is written as errors of its own: any other value under these names is a field like any (`error: 'invalid_grant'`). */
const isFollowed = (key: string, value: unknown): boolean =>
  key === 'errors' ? Array.isArray(value) : (key === 'error' || key === 'suppressed') && isError(value);

/**
 * Copies the own fields of `source` into `target`, each read on its own. An object becomes `[…]`: the print of Node stops at depth 2,
 * the log's rules at 6, so nested data must not show where it did not before. A key whose value is `undefined` stays a key: a
 * Postgres error is recognised by its fields.
 */
function copyFields<T extends object>(source: object, target: T, ofError = false): T {
  for (const key of Object.keys(source)) {
    if (ofError && OWN_PARTS.has(key)) continue;
    let value: unknown;

    try {
      value = (source as Record<string, unknown>)[key];
      if (ofError && isFollowed(key, value)) continue;
    } catch {
      value = OMITTED;
    }

    if ((typeof value === 'object' && value !== null) || typeof value === 'function') value = OMITTED;
    // A `bigint` would make the JSON of all fields fail.
    else if (typeof value === 'bigint') value = String(value);
    // Not assigned: a key like `__proto__` from parsed input stays a field.
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  }

  return target;
}

/** `error` without what {@link describeError} would follow or write deeper than one level. */
function copyOf(error: Error): Error {
  const copy = new Error();
  const message = messageOf(error);
  const stack = stackOf(error);

  copy.stack = stack.includes(message) ? stack : `${thrownName(error)}: ${message}\n${stack}`;

  return copyFields(error, copy, true);
}

/** The class and message alone, for an error whose description failed; the class alone when the message cannot be masked. */
function shortText(thrown: unknown, redactor: Redactor): string {
  try {
    return redactor.text(`${thrownName(thrown)}: ${messageOf(thrown)}`);
  } catch {
    return `${thrownName(thrown)} (its text could not be masked)`;
  }
}

function described(thrown: unknown, redactor: Redactor): string {
  const parts: string[] = [];
  const seen = new Set<object>();
  let written = 0;

  const add = (value: unknown, label: string, depth: number): void => {
    // What the framework shows of an error with values it must not record (an encrypted job's).
    const shown = shownFor(value) ?? value;
    const object = typeof shown === 'object' && shown !== null ? shown : undefined;

    if (object) {
      if (seen.has(object)) return;
      seen.add(object);
    }

    if (written >= MAX_ERRORS || depth > MAX_DEPTH) {
      if (parts.at(-1) !== CUT) parts.push(CUT);

      return;
    }

    written++;

    // One that cannot be described costs the others nothing.
    try {
      if (!object) parts.push(label + describeError(shown, redactor));
      else if (!isError(object)) parts.push(label + describeError(copyFields(object, {}), redactor));
      else parts.push(label + describeError(copyOf(object), redactor));
    } catch {
      parts.push(label + shortText(shown, redactor));

      return;
    }

    if (!object || !isError(object)) return;

    try {
      addChildren(object, depth + 1);
    } catch {
      parts.push(CUT);
    }
  };

  const addChildren = (error: Error, depth: number): void => {
    const errors = read(error, 'errors');

    if (Array.isArray(errors)) for (const each of errors.slice(0, MAX_ERRORS + 1)) add(each, 'Aggregated: ', depth);

    for (const key of ['error', 'suppressed']) {
      const other = read(error, key);

      if (isError(other)) add(other, `${key}: `, depth);
    }

    const cause = read(error, 'cause');

    if (cause !== undefined) add(cause, 'Caused by: ', depth);
  };

  add(thrown, '', 0);

  return parts.join('\n');
}

/** `terminalText` keeps colours, as its callers set them. Here all text is the error's, and a colour could hide the rest of it. */
const withoutColours = (text: string): string => terminalText(text.replaceAll('\u001b', '\\u001b'));

/**
 * Anything thrown as the text a process prints when it ends through it: stack, type, message, fields and causes, masked with
 * `redactor`, without control characters. Bounded, and never throws.
 */
export function fatalErrorText(thrown: unknown, redactor: Redactor): string {
  try {
    return withoutColours(described(thrown, redactor));
  } catch {
    return withoutColours(shortText(thrown, redactor));
  }
}

/** `process._fatalException`: Node asks it about every uncaught error and prints the error itself only when it returns `false`. */
type Fatal = (this: unknown, error: unknown, fromPromise: boolean) => boolean;

// Node's exit code when the function above throws: a handler or a monitor threw.
const HANDLER_FAILED = 7;

let redactorSource = (): Redactor => new Redactor();
let installed = false;

/** @internal The redactor that masks a fatal error from here on, asked when the error comes. */
export function maskFatalErrorsWith(source: () => Redactor): void {
  redactorSource = source;
}

const STACK_OVERFLOW = 'Maximum call stack size exceeded';

/** Node's C++ test for a stack overflow, narrowed: a `RangeError` of this realm itself, no subclass. */
const isStackOverflow = (error: unknown): boolean =>
  types.isNativeError(error) &&
  Object.getPrototypeOf(error) === RangeError.prototype &&
  read(error, 'message') === STACK_OVERFLOW;

/**
 * Writes to the descriptor itself: `process.stderr.write` may be replaced by app code, and what it buffers is lost at the exit.
 * The first error ends the write, as a wait would delay the end: what a full or closed pipe does not take is lost, as with
 * Node's print.
 */
function writeStderr(text: string): void {
  try {
    let rest = Buffer.from(text);

    while (rest.length > 0) {
      const written = writeSync(2, rest);

      if (written === 0) break;
      rest = rest.subarray(written);
    }
  } catch {
    // EAGAIN, EPIPE, EBADF: nowhere left to say it.
  }
}

/** The report of `--report-uncaught-exception`, which Node writes only inside the print this takes the place of. */
function writeReport(thrown: unknown): void {
  try {
    if (process.report.reportOnUncaughtException)
      process.report.writeReport(isError(thrown) ? thrown : new Error(messageOf(thrown)));
  } catch {
    // The process ends either way.
  }
}

/**
 * Takes the place of Node's print of the error that ends the process, which shows every field of the error and of its causes.
 * Everything Node does before it (monitors, capture callbacks, `uncaughtException` listeners, the `exit` event) has happened, as
 * this asks Node's own function first and listens to no event. See docs/logging.md#an-error-nobody-handles.
 *
 * @internal Only for the launcher (`bin/marmeon.js`); not part of the public API.
 */
export function maskFatalErrors(): void {
  const native = process as unknown as { _fatalException?: Fatal; reallyExit(code: unknown): never };
  const original = native._fatalException;
  // Taken before app code can wrap it: Node's own end does not go through a wrapper.
  const exit = native.reallyExit;

  if (installed) return;
  installed = true;

  // The function is not documented: a Node without it prints as it does, and nobody should rely on a mask that is not there.
  if (typeof original !== 'function') {
    writeStderr(`marmeon: Node.js ${process.version} prints an error that nobody handles itself, with its fields unmasked.\n`);

    return;
  }

  // No part may end this early: a `false` that reaches Node would print the error raw.
  const end = (error: unknown, fromPromise: boolean, code: unknown): never => {
    let text = 'an error (its text could not be masked)';

    try {
      text = fatalErrorText(error, redactorSource());
    } catch {
      // The text above stays.
    }

    const kind = fromPromise ? 'Unhandled rejection' : 'Uncaught exception';
    // Indented, as `printError` does: a line break in a message must not start a line that looks like another log line.
    const indented = text.replaceAll('\n', '\n  ');

    writeStderr(`✗ ${kind}, the process ends:\n  ${indented}\n\nNode.js ${process.version}\n`);
    writeReport(error);

    return exit.call(process, code);
  };

  native._fatalException = function (error, fromPromise) {
    let handled: boolean;

    try {
      handled = original.call(this, error, fromPromise);
    } catch (thrown) {
      // A stack overflow here goes back to a `try`/`catch` of the app, as in Node. A new one: without such a handler Node prints
      // what is thrown here, with every field and cause of an object of the app.
      if (isStackOverflow(error) && isStackOverflow(thrown)) throw new RangeError(STACK_OVERFLOW);

      return end(thrown, false, HANDLER_FAILED);
    }

    return handled === false ? end(error, fromPromise, process.exitCode ?? 1) : handled;
  };
}
