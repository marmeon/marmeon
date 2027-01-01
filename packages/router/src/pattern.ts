/**
 * Reading route patterns — the one tokenizer behind URLs, the browser's path comparison, the bind check, the server and the
 * tables. Free of imports: the browser loads it through `url.ts`.
 */

/** A literal stretch of a route pattern. */
export interface LiteralToken {
  readonly text: string;
}

/** A parameter of a route pattern, with the `/` before it: `/:year{[0-9]{4}}` or `/:page?`. */
export interface ParameterToken {
  readonly name: string;
  /** The regular expression between the braces, without them. */
  readonly constraint: string | undefined;
  readonly optional: boolean;
  /** `/:path*`: the whole rest of the path, as one value (zero or more segments). Always the last token, with no constraint. */
  readonly rest: boolean;
}

export type PatternToken = LiteralToken | ParameterToken;

/** The name of the rest parameter a trailing `/*` stands for: no name a route can give, so it fills no value. */
export const ANONYMOUS_REST = '*';

/**
 * What the anonymous rest of the matched path held, by request: `ctx.params` leaves it out, and the page alternates of a
 * localized route need it to name the same page in every language. @internal
 */
export const anonymousRestOf = new WeakMap<Request, string>();

/**
 * Reads a route pattern (`/users/:user/links/:link?`, `/archive/:year{[0-9]{4}}`) into literals and parameters — the one reading
 * of a pattern for URLs, the browser, the bind check, the server and the tables. A constraint runs to the `}` that closes its
 * `{`: braces nest, a character class (`[}]`) and a backslash escape are skipped. A constraint that is never closed is text ({@link patternProblem} refuses it).
 * A name is whatever follows `/:` up to `/`, `{`, `?` or `*`; a `*` after it makes the parameter the rest of the path. Whether it is a valid one is {@link isParameterName}'s to say.
 * A `*` that is the whole last segment (`/files/*`, `/*`) is the rest of the path too, with the name {@link ANONYMOUS_REST}.
 */
export function tokenizePattern(pattern: string): readonly PatternToken[] {
  const tokens: PatternToken[] = [];
  let text = '';
  let i = 0;
  let closed = true;

  while (i < pattern.length) {
    if (pattern[i] !== '/' || pattern[i + 1] !== ':') {
      text += pattern[i++];
      continue;
    }

    let cursor = i + 2;

    while (cursor < pattern.length && !'/{?*'.includes(pattern[cursor]!)) cursor++;
    const name = pattern.slice(i + 2, cursor);
    const rest = pattern[cursor] === '*';

    if (rest) cursor++;
    let constraint: string | undefined;

    if (pattern[cursor] === '{') {
      const end = closingBrace(pattern, cursor + 1);

      if (end === -1) {
        text += pattern.slice(i);
        closed = false;
        break;
      }

      constraint = pattern.slice(cursor + 1, end);
      cursor = end + 1;
    }

    const optional = pattern[cursor] === '?';

    if (text) tokens.push({ text });
    text = '';
    tokens.push({ name, constraint, optional, rest });
    i = cursor + (optional ? 1 : 0);
  }

  if (closed && text.endsWith('/*')) {
    text = text.slice(0, -2);
    if (text) tokens.push({ text });
    tokens.push({ name: ANONYMOUS_REST, constraint: undefined, optional: false, rest: true });

    return tokens;
  }

  if (text) tokens.push({ text });

  return tokens;
}

/** The index of the `}` closing a constraint whose content begins at `from`, or -1. */
function closingBrace(pattern: string, from: number): number {
  let inClass = false;
  let depth = 1;

  for (let i = from; i < pattern.length; i++) {
    const char = pattern[i];

    if (char === '\\') i++;
    else if (inClass) inClass = char !== ']';
    else if (char === '[') inClass = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return i;
  }

  return -1;
}

/** Whether `name` can name a route parameter: letters, digits and `_`, not starting with a digit. */
export function isParameterName(name: string): boolean {
  return /^[A-Za-z_]\w*$/.test(name);
}

/**
 * What keeps `pattern` from being read the same way by the server, `fillPath`, the browser and the sitemap — or `undefined`
 * when it is fine. The server's router reads a parameter followed by text in its segment (`/:x.json`) or an optional parameter
 * before more path (`/:x?/b`) differently, and a repeated name or a named group in a constraint breaks the browser's matching.
 * A constraint that is no regular expression on its own (`x)|(y`) is refused too: the router wraps a constraint in a group,
 * which would hide such a split and match the route by a prefix or a suffix. So is a back reference (`(a|b)\1`): the
 * constraints of a pattern are numbered together in one expression, and the number would not mean what it does alone.
 * A `*` in fixed text that is not a whole last segment (`/files*`, or a star in the middle) is refused as well: it would match only a literal `*`.
 */
export function patternProblem(pattern: string): string | undefined {
  const tokens = tokenizePattern(pattern);
  const seen = new Set<string>();

  for (const [index, token] of tokens.entries()) {
    if ('text' in token) {
      if (/\/:[^/{?]*\{/.test(token.text))
        return `Route pattern ${pattern} has a constraint that is never closed: every { needs its }.`;
      if (token.text.includes('*'))
        return `Route pattern ${pattern} has a * in its fixed text: there it matches only a literal *, and a route almost always means a wildcard, so the pattern is refused instead. Write /:rest* to take the rest of the path under a name, or end the pattern in /* to take it without one.`;
      continue;
    }

    if (token.name === ANONYMOUS_REST) continue;

    if (!isParameterName(token.name)) {
      return `Route parameter [${token.name}] in ${pattern} is no name: use letters, digits and _, starting with a letter or _ (:user_id).`;
    }

    if (seen.has(token.name))
      return `Route parameter [${token.name}] appears twice in ${pattern}: give each parameter its own name.`;
    seen.add(token.name);
    if (token.constraint !== undefined && /\(\?<[^=!]/.test(token.constraint)) {
      return `The constraint of parameter [${token.name}] in ${pattern} names a group: use (…) or (?:…) without a name.`;
    }

    if (token.constraint !== undefined && !isRegExp(token.constraint)) {
      return `The constraint of parameter [${token.name}] in ${pattern} is no regular expression on its own, for example because of an unbalanced group or bracket, a repeat with nothing before it, a range out of order or a \`\\k\` escape.`;
    }

    if (token.constraint !== undefined && hasBackReference(token.constraint)) {
      return `The constraint of parameter [${token.name}] in ${pattern} has a back reference (\\1 to \\9): the groups of every constraint are numbered together in the whole pattern, so the number would point at another group. Write the alternatives out instead, (?:aa|bb) for (a|b)\\1.`;
    }

    const next = tokens[index + 1];

    if (token.rest) {
      if (token.constraint !== undefined || token.optional)
        return `Parameter [${token.name}*] in ${pattern} takes the rest of the path: it has no constraint and no ?.`;
      if (next !== undefined) return `Parameter [${token.name}*] in ${pattern} takes the rest of the path: it has to be last.`;
    }

    if (token.optional && next !== undefined)
      return `Optional parameter [${token.name}] in ${pattern} is not last: only the last parameter of a path may end in ?.`;
    if (next !== undefined && 'text' in next && !next.text.startsWith('/')) {
      return `Parameter [${token.name}] in ${pattern} is followed by text in its segment: a parameter fills a whole segment (put the text into its constraint, or after a /).`;
    }
  }

  return undefined;
}

/**
 * Whether `source` is a regular expression on its own and holds no `\k` escape. Named groups are refused, so a `\k` would be
 * the letter `k` for the server's router, while `matchParams` reads it as a reference to a group or throws.
 */
function isRegExp(source: string): boolean {
  for (let i = 0; i < source.length; i++) if (source[i] === '\\' && source[++i] === 'k') return false;
  try {
    new RegExp(source);

    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `source` holds a back reference, `\1` to `\9`, outside a character class. `\0` and a class (`[\1]`) are no
 * reference, and an escaped backslash followed by a digit (`\\1`) is a literal one.
 */
function hasBackReference(source: string): boolean {
  let inClass = false;

  for (let i = 0; i < source.length; i++) {
    const char = source[i];

    if (char === '\\') {
      if (!inClass && /[1-9]/.test(source[i + 1] ?? '')) return true;
      i++;
    } else if (inClass) inClass = char !== ']';
    else if (char === '[') inClass = true;
  }

  return false;
}

/**
 * The parameters of `pathname` read against `pattern`, as they stand in the path (not decoded); `undefined` when the path is
 * none of the pattern's. An optional parameter the path leaves out is no key; a pattern that can be empty also matches `/`. A trailing slash is ignored.
 * `written` respells the pattern's fixed text, never a constraint, for a path that spells that text another way.
 */
export function matchParams(
  pattern: string,
  pathname: string,
  written: (text: string) => string = (text) => text,
): Record<string, string> | undefined {
  let source = '';

  for (const token of tokenizePattern(pattern)) {
    if ('text' in token) {
      source += escapeRegExp(written(token.text));
      continue;
    }

    const group = isParameterName(token.name) ? `?<${token.name}>` : '';

    // The rest of the path is nothing at all or a slash and the remainder, read raw like every other parameter.
    if (token.rest) {
      source += `(?:/(${group}[^]*))?`;
      continue;
    }

    const segment = `/(${group}${token.constraint ?? '[^/]+'})`;

    source += token.optional ? `(?:${segment})?` : segment;
  }

  // The lookbehind starts a match only at the first slash of a run: linear on a long run that does not reach the end.
  const trimmed = pathname.length > 1 ? pathname.replace(/(?<!\/)\/+$/, '') : pathname;
  const matcher = new RegExp(`^${source || '/'}$`);
  // A pattern that can be empty (`/:page?`, `/:path*`) answers `/`, as the server's router does.
  const found = matcher.exec(trimmed || '/') ?? (trimmed === '/' ? matcher.exec('') : null);

  if (!found) return undefined;
  const params: Record<string, string> = {};

  for (const [name, value] of Object.entries(found.groups ?? {})) if (value !== undefined) params[name] = value;
  // The rest of the path left out is `''`, as the server gives it.
  for (const token of tokenizePattern(pattern)) {
    if ('rest' in token && token.rest && token.name !== ANONYMOUS_REST) params[token.name] ??= '';
  }

  return params;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether a decoded value holds a dot segment (`.` or `..`, ended by `/`, `\`, `?`, `#` or the end) at least as the WHATWG URL
 * parser reads it when the value goes into a URL unencoded: tab and line breaks are dropped, `%2e` is a dot, and a space or control
 * character after the dots does not count (the parser drops them at the end of a URL; read anywhere, on purpose, to fail closed).
 * Another parser reads otherwise: whoever puts a value into a URL uses `encodeURIComponent`.
 *
 * @internal
 */
export function holdsDotSegment(value: string): boolean {
  const read = value.replace(/[\t\n\r]/g, '').replace(/%2e/gi, '.');

  if (!read.includes('.')) return false;

  // oxlint-disable-next-line no-control-regex -- the C0 range and the space may follow the dots
  return /(?:^|[/\\])\.\.?[\u0000-\u0020]*(?=[/\\?#]|$)/.test(read);
}

/**
 * Why `decoded` — one segment of the rest of a path, percent-decoded — cannot be part of it, or `undefined`: empty, a dot
 * segment, or holding a `/`, a `\` or a control character. With these refused, `'/' + path` is always a path of this site.
 * One rule for the server, which reads a request, and for `fillPath`, which builds a link.
 */
export function restSegmentProblem(decoded: string): string | undefined {
  if (decoded === '') return 'is empty';
  if (decoded === '.' || decoded === '..') return 'is a dot segment';
  if (decoded.includes('/')) return 'contains a /';
  if (decoded.includes('\\')) return 'contains a \\';
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what it refuses
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return 'contains a control character';
  // Read once more, as a URL parser does: `%2e%2e` (from `%252e%252e`) or `.. ` is a dot segment too.
  if (holdsDotSegment(decoded)) return 'is a dot segment';

  return undefined;
}
