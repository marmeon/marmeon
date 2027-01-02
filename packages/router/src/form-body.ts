/**
 * The fields of an `application/x-www-form-urlencoded` body, the same as `new URLSearchParams(text)` gives. Node 26 looks for
 * the `=` of a field up to the end of the text, and slowly when the text holds certain non-ASCII characters. Each field is
 * therefore parsed on its own, and no list of fields is made.
 *
 * @internal
 */
export function* formBodyFields(text: string): Generator<[string, string]> {
  // The parser drops one leading `?`: the body's is skipped here, and each field gets one for the parser to drop.
  let start = text.startsWith('?') ? 1 : 0;

  while (start < text.length) {
    let end = text.indexOf('&', start);

    if (end === -1) end = text.length;
    if (end > start) yield* new URLSearchParams(`?${text.slice(start, end)}`);
    start = end + 1;
  }
}
