import { shownFor } from '@marmeon/core/internal';

/**
 * What an error prints as in a log line: `String(error)`, or with `withStack` an `Error`'s stack (else its message). Total: a value
 * without `toString` or a throwing `message`/`stack` getter gives `'Unprintable error'`, so building a field never fails the line.
 */
export function printable(original: unknown, withStack = false): string {
  const error = shownFor(original) ?? original;

  try {
    return error instanceof Error && withStack ? String(error.stack ?? error.message) : String(error);
  } catch {
    return 'Unprintable error';
  }
}

/** The message of a failure for a log line: an `Error`'s `message`, else the value printed. Total, like {@link printable}. */
export function printableMessage(original: unknown): string {
  const failure = shownFor(original) ?? original;

  try {
    return failure instanceof Error ? String(failure.message) : String(failure);
  } catch {
    return 'Unprintable error';
  }
}
