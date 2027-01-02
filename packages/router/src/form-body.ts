/**
 * The text of an `application/x-www-form-urlencoded` body, with each `+` already a space. Node's `URLSearchParams` keeps every `+`
 * it replaces as a string piece of its own, about 32 bytes, so a value of many `+` takes far more heap than the body. In UTF-8 the
 * byte is always a `+`, and `%2B` stays. The bytes given are not changed: `requestBytes()` keeps them for signature checks.
 *
 * @internal
 */
export function formBodyText(bytes: Uint8Array): string {
  const first = bytes.indexOf(0x2b);

  if (first === -1) return new TextDecoder().decode(bytes);
  const copy = new Uint8Array(bytes);

  for (let index = first; index < copy.length; index++) if (copy[index] === 0x2b) copy[index] = 0x20;

  return new TextDecoder().decode(copy);
}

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
