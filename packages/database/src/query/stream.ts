import type { Kysely } from 'kysely';
import type { SchemaMetadata } from '../metadata.ts';
import { streamStatement, unlessAborted, usableMetadata, type Writer } from './statement.ts';

/** Refuses a handle whose driver cannot stream, before anything is sent. */
export function checkStreams(db: Kysely<any>): void {
  const { driver }: SchemaMetadata = usableMetadata(db);

  if (driver === 'pgsql')
    throw new TypeError(
      'stream() reads row by row on SQLite and MySQL, and the Postgres driver has no such way, so the query was not sent: read the rows in parts with cursorPaginate(), or with the chunk() of a repository.',
    );
}

/**
 * The rows one by one. Both drivers that stream give one row at a time, whatever size is asked for.
 *
 * Once `signal` fires, the stream is closed at once, also while the body of the loop waits, so the connection goes back; the next
 * read throws the reason, never a plain end, which would look like a complete result. Kysely is not handed the signal: it would
 * print the later error of the statement with `console.error`.
 */
export async function* streamedRows(
  db: Kysely<any>,
  write: Writer,
  signal: AbortSignal | undefined,
  of: object,
): AsyncGenerator<Record<string, unknown>, void, undefined> {
  signal?.throwIfAborted();
  const chunks = streamStatement(db, write, 1, { ...optional(signal), of });
  let closing: Promise<unknown> | undefined;
  // Behind a read that is under way, else at once.
  const close = () => (closing ??= Promise.resolve(chunks.return?.()));
  // What fails from here on reaches the query log, which tells the app's log.
  const abort = () => void close().catch(() => {});

  signal?.addEventListener('abort', abort, { once: true });

  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = chunks.next();
      const chunk = await (signal ? unlessAborted(next, signal) : next);

      if (chunk.done) return;

      for (const row of chunk.value.rows) {
        yield row;
        signal?.throwIfAborted();
      }
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    // Aborted: the close may wait for a read the caller no longer waits for.
    if (signal?.aborted) abort();
    else await close();
  }
}

/** The options of a statement: a signal that is not there is no key of them. */
export const optional = (signal: AbortSignal | undefined): { signal?: AbortSignal } => (signal ? { signal } : {});
