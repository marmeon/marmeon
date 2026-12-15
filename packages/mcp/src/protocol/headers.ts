const SENTINEL_START = '=?base64?';
const SENTINEL_END = '?=';
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;
const CONTROL = /[\p{Cc}]/u;

/**
 * The value of an `Mcp-Name` header (the sentinel is for it and for `Mcp-Param-*` only, never for `Mcp-Method` or the protocol version): either `=?base64?<base64>?=` (exact lowercase markers, canonical base64, strict UTF-8 that keeps a leading byte order mark, no control
 * characters once decoded) or printable ASCII without a leading or trailing space. `undefined` when the value is neither (the caller
 * answers a header mismatch).
 */
export function decodeHeaderValue(value: string | null): string | undefined {
  if (value === null) return undefined;

  if (
    value.startsWith(SENTINEL_START) &&
    value.endsWith(SENTINEL_END) &&
    value.length >= SENTINEL_START.length + SENTINEL_END.length
  ) {
    const encoded = value.slice(SENTINEL_START.length, value.length - SENTINEL_END.length);

    if (!BASE64.test(encoded) || encoded.length % 4 !== 0) return undefined;

    const bytes = Buffer.from(encoded, 'base64');

    if (bytes.toString('base64') !== encoded) return undefined;

    let decoded: string;

    try {
      decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return undefined;
    }

    return CONTROL.test(decoded) ? undefined : decoded;
  }

  if (!PRINTABLE_ASCII.test(value) || value !== value.trim()) return undefined;

  return value;
}
