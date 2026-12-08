/**
 * The text of an answer up to `maxBytes`. A longer body is cancelled and read as no text, and so is one that cannot be read (locked
 * or already read), has none, or yields anything but bytes: the status of the answer still counts, so a caller judges the status
 * first and uses this only for a diagnostic. Reading stops at the chunk that passes `maxBytes`, which is dropped. Throws a
 * `TypeError` when `maxBytes` is not a whole number of at least 0; never throws for the answer.
 * @internal
 */
export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('maxBytes must be a whole number of at least 0.');
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    reader = response.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let total = 0;

    for (;;) {
      const next = await reader.read();

      if (next.done) break;
      const chunk: unknown = next.value;

      // a transport of its own can yield strings; nothing of the answer goes into an error
      if (!(chunk instanceof Uint8Array)) {
        void reader.cancel().catch(() => {});

        return '';
      }

      total += chunk.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});

        return '';
      }

      chunks.push(chunk);
    }

    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  }
}
