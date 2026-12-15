/**
 * Decodes `value` with `decode`; when the whole string is not decodable (a stray `%`, invalid UTF-8), each run of `%XX`
 * escapes is decoded on its own and a run that fails stays as written.
 */
function decodeLeniently(value: string, decode: (part: string) => string): string {
  try {
    return decode(value);
  } catch {
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decode(run);
      } catch {
        return run;
      }
    });
  }
}

/** `decodeURI` that leaves `%25` as written, so one `%` in the result never starts an escape that was not in the request. */
const decodePath = (value: string): string => decodeURI(value.includes('%25') ? value.replaceAll('%25', '%2525') : value);

/**
 * The path of a request URL as the router reads it, decoded once: the reading a request path gets wherever Marmeon matches
 * it (`claimedBy`, `fallbackFor`). The rest parameter's value is not taken from it but from the raw path. `%2F`, `%3F`, `%23`
 * and the other reserved escapes stay as written, and so does `%25` (the path `/a%25b` reads `/a%25b`); every other escape is
 * decoded. A `%` without two hex digits stays as it is; when the decoded path would read differently as a URL path, every
 * such `%` is read as `%25` instead. A sequence that does not decode (invalid UTF-8) stays as written while the rest is decoded.
 *
 * `url` is a path or an absolute URL, which has to carry a path (a `Request`'s URL always does); the query and fragment are cut off.
 *
 * @internal
 */
export function requestPath(url: string): string {
  const start = url.startsWith('/') ? 0 : url.indexOf('/', url.indexOf(':') + 4);

  if (start === -1) return '';

  let end = url.length;

  for (let i = start; i < url.length; i++) {
    const code = url.charCodeAt(i);

    if (code === 63 || code === 35) {
      end = i;
      break;
    }
  }

  const path = url.slice(start, end);

  if (!path.includes('%')) return path;

  const decoded = decodeLeniently(path, decodePath);

  if (!/%(?![0-9A-Fa-f]{2})/.test(path)) return decoded;

  // A bare `%` next to digits the decoding produced can read as an escape once the path is parsed again as a URL;
  // then the path counts every bare `%` as a literal one.
  const reparsed = new URL('http://localhost');

  reparsed.pathname = decoded.replace(/[\\\t\n\r]/g, encodeURIComponent);

  if (decodeLeniently(reparsed.pathname, decodePath) === decoded) return decoded;

  return decodeLeniently(path.replace(/%(?![0-9A-Fa-f]{2})/g, '%25'), decodePath);
}

/**
 * A route parameter's value decoded once: `%XX` escapes become their characters, one that does not decode (a stray `%`,
 * invalid UTF-8) stays as written. A value without `%` is returned as it is.
 *
 * @internal
 */
export function decodeParam(value: string): string {
  return value.includes('%') ? decodeLeniently(value, decodeURIComponent) : value;
}
