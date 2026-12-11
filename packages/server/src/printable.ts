/**
 * What an error prints as in a log line: `String(error)`, or with `withStack` an `Error`'s stack (else its message). Total: a value
 * without `toString` or a throwing `message`/`stack` getter gives `'Unprintable error'`, so building a field never fails the line.
 */
export function printable(error: unknown, withStack = false): string {
  try {
    return error instanceof Error && withStack ? String(error.stack ?? error.message) : String(error);
  } catch {
    return 'Unprintable error';
  }
}
