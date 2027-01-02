import { types } from 'node:util';
import type { Application } from './application.ts';
import { withCode } from './error-codes.ts';
import { objectFromEntries } from './object-from-entries.ts';
import { messageOf, thrownName } from './thrown-name.ts';

/**
 * Keys whose values never reach a log (or a stored error): passwords, tokens, secrets, credentials, keys, one-time codes,
 * session ids, recovery codes, card data and cookies. `code` and `auth` count only as the whole name, or as a whole step of a name
 * with brackets (`user[code]`), and `otp` only as a word of its
 * own (`otp`, `totp_code`, `otpCode`, `user_otp` — not `footprint`; `userOtp` is told by {@link Redactor.isSensitive}); an error's
 * own `code` (`ECONNREFUSED`) is never hidden.
 */
export const REDACTED_KEYS =
  /pass(word)?|secret|token|authorization|cookie|remember|api[-_]?key|signature|credential|private[-_]?key|app[-_]?(?:previous[-_]?)?keys?|encryption[-_]?key|session[-_]?id|jwt|dsn|recovery|cvv|cvc|card[-_]?number|(?:mfa|2fa|two[-_]?factor|verification|sms|auth)[-_]?code|(?:^|[-_])t?otp|^(?:x-)?auth$|^code$/i;
// `userOtp`, `totpSecret`: an `otp` at a camel-case boundary — told from `footprint` by its capital, which `REDACTED_KEYS` ignores.
const CAMEL_OTP = /[a-z](?:Otp|Totp)/;

const BRACKET = /[[\]]/;
const isCoreName = (name: string): boolean => REDACTED_KEYS.test(name) || CAMEL_OTP.test(name);
// A name with brackets is also read by its parts between them, and with `[` alone starting a step (`user[api]_key` → `api_key`).
const steps = (key: string): string[] => [...key.split(/[[\]]+/), ...key.replaceAll('[]', '').replaceAll(']', '').split('[')];

/**
 * The fields of a Postgres error that quote values: `Failing row contains (…)`, `JSON data, line 1: {…`, and the statement a database
 * function built with them.
 */
const ROW_FIELDS: ReadonlySet<string> = new Set(['detail', 'where', 'internalQuery']);
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * Whether `key` of `owner` quotes values: a field of a Postgres server error, told by its fields and not its class (pg can be installed
 * twice, and a copy has no class). `routine` must be there as a key, whatever its value: pg always sets it, while an error of an app's
 * own with `severity`, `code` and `detail` has none and stays readable.
 */
function quotesRow(owner: object, key: string, value: unknown): boolean {
  if (!ROW_FIELDS.has(key) || value === undefined || value === null) return false;
  const { severity, code } = owner as { severity?: unknown; code?: unknown };

  return typeof severity === 'string' && typeof code === 'string' && SQLSTATE.test(code) && Object.hasOwn(owner, 'routine');
}

/** How deep {@link Redactor.log} follows a log context; deeper values are written as `[…]`. */
const MAX_DEPTH = 6;
/** How many causes an error's message and stack name at most. */
const MAX_CAUSES = 5;
/** Written for a value whose `toJSON` cannot be run. A constant, never the error: its message may quote the value. */
const UNSERIALIZABLE = '[unserializable]';
/** Written where {@link Redactor.log} leaves a value out: too deep, or past what one call writes. */
const CUT = '[…]';
// How many values one call of `Redactor.log` writes: 1,000 rows of 18 fields fit, objects that refer to each other many times do not.
const MAX_VALUES = 20_000;
// What each error a message and stack name (an error and its causes) takes of them: a stack is much longer than a field.
const ERROR_VALUES = 20;
// How many errors directly in the context are written with no room left: the logged error must not get lost, but a context may
// hold thousands of them (errors by id).
const SPARE_ERRORS = 10;

/** How many values a call of `Redactor.log` still writes. Per call: a `toJSON` of the app may log while the call runs. */
interface Budget {
  left: number;
  spareErrors: number;
}

/** The first items of `list` that `budget` has room for, taken from it; `more` says that the list holds others. */
function take<T>(list: Iterable<T>, budget: Budget): { items: T[]; more: boolean } {
  const items: T[] = [];
  let more = false;

  for (const item of list) {
    if (items.length === budget.left) {
      more = true;
      break;
    }

    items.push(item);
  }

  budget.left -= items.length;

  return { items, more };
}

// What follows a name, for the core's own names and the ones an app adds alike (one source, so the two cannot drift apart): the
// separator (`=`, `: `, `":` of JSON, `': ` of `util.inspect`) and the value. A value in quotes goes to its closing quote of the
// same kind (a JSON string `"correct horse battery"` whole; `\"` does not close it) or, when the text is cut off, to the end of
// the line: a stored error often ends in the middle of a JSON body, and what follows an opening quote is a value to the end. One
// without quotes goes to the next space, quote or delimiter. A statement's `?`/`$1` placeholder stays readable when it is
// the whole value (`"?"`, `password = ?`, not `"?secret"`). A value in quotes is never left for the unquoted branch once
// its quote opened: it either matches whole or is
// empty. The second form is a JSON string inside a JSON string (`{"error":"{\"password\":\"x y\"}"}`): its quotes are `\"`.
// Linear: every quoted loop is unrolled (`plain*(?:escape plain*)*`, no group repeated per character: a long value would
// overflow the stack), its alternatives start with different characters, and it ends at its quote or the line's end, so after
// a miss only the other kind of quote can run far again on the same line.
const quoted = (quote: string): string =>
  String.raw`${quote}(?!${quote}|\[redacted\]${quote}|\?${quote}|\$\d+${quote}|\\?(?:\n|$))([^${quote}\\\n]*(?:\\[^\n][^${quote}\\\n]*)*)(${quote}|(?=\\?(?:\n|$)))`;
// Where the value of a name in a URL query ends beyond its delimiters: a closing tag (`</`) and a `)` or `>` that closes a `(` or `<`
// opening a URL (`label (https://…)`, `<https://…>`, the way `textFromHtml` and plain-text mail write a link) when whitespace, a
// quote, `<` or the end of the text follows. A raw `<` is never in a serialized query and HTML text escapes it, so `</` is a tag;
// `)` and `>` are valid in a query (RFC 6749 lets a `code` hold them), so they end the value only here, where a URL is certain.
// Over-redacted on purpose (the rest of the run goes with the value): an opening tag after a link (`<br>`), an unquoted attribute's `>`,
// a link followed by punctuation or text (`(https://…).`, `(https://…)Sent`), `(see https://…)`, `[label](https://…)`. The first
// character is always part of the value, so `?token=</a>` is masked. Free text outside a query keeps one rule: to whitespace or a
// delimiter. The lookbehinds read back to the previous bracket or whitespace only: linear.
const CLOSING_PAREN = String.raw`\)(?<=(?:^|[\s"'])\([a-z][\w+.-]*:\/\/[^\s()]*\))(?=[\s"'<]|$)`;
const CLOSING_ANGLE = String.raw`>(?<=(?:^|[\s"'])<[a-z][\w+.-]*:\/\/[^\s<>]*>)(?=[\s"'<]|$)`;
const VALUE_END = String.raw`<\/|${CLOSING_PAREN}|${CLOSING_ANGLE}`;
// The value of a name in a URL query, unrolled (`plain*(?:bracket plain*)*`: no group repeated per character).
const queryValue = (stops: string): string => {
  const bracket = String.raw`(?!${VALUE_END})[<>)]`;
  const plain = String.raw`[^\s${stops}<>)]`;

  return String.raw`[^\s${stops}]${plain}*(?:${bracket}${plain}*)*`;
};
const VALUE_STOPS = String.raw`"'&,;}`;
// A `?`/`$1` placeholder is the whole value when whitespace, a delimiter, the end or a `)` that is itself followed by one of
// those (or another `)`) comes next: `(password = ?)` keeps it, `?)secret` and `$1</td>` are masked.
const PLACEHOLDER_END = String.raw`(?![^\s"'&,;)}]|\)(?![\s"'&,;})]|$))`;
const valueTail = (taken: string): string =>
  String.raw`(?:(["']?\s*[:=]\s*)(?:${quoted('"')}|${quoted("'")}|("?)(?!${taken}(?:\?|\$\d+)${PLACEHOLDER_END})((?:Bearer|Basic)\s+)?[^\s"'&,;}]+)|((?:\\?["'])?\s*[:=]\s*)\\"(?!\[redacted\]\\")(?=[^"\\\n]|\\[^"\n])([^"\\\n]*(?:\\(?:[^"\\\n]|\\\\[^\n]|\\[^"\\\n])[^"\\\n]*)*)(\\"|(?=["\\\n]|$)))`;
// A value without quotes that starts with `[redacted]` is left alone: a pass before this one took it.
const VALUE_TAIL = valueTail(String.raw`\[redacted\]|`);
// Groups after the name (group 1): 2 separator, 3 and 5 the text inside double and single quotes, 4 and 6 the closing quote or
// nothing, 7 an opening quote without a closing one, 8 `Bearer `/`Basic `; 9 the separator of a stringified value, 10 its text,
// 11 its closing `\"` or nothing.
const keyValuePattern = (name: string, before: string): RegExp => new RegExp(`${before}(${name})${VALUE_TAIL}`, 'gi');
// The same names as a URL query parameter: right after `?`, `&`, `#` or `&amp;`, with a bare `=` (no `;` alone: `Host=h;Password=x` is
// no URL). The value ends as `queryValue` says. Runs before `keyValuePattern`, which skips what it masked; masking `[redacted]`
// again gives `[redacted]`, so no lookahead for it. A `Bearer `/`Basic ` scheme and a placeholder are left to `keyValuePattern`
// (it keeps them readable).
const queryPattern = (name: string): RegExp =>
  new RegExp(
    String.raw`(?<=[?&#]|&amp;)(${name})=(?!(?:Bearer|Basic)\s|(?:\?|\$\d+)${PLACEHOLDER_END})${queryValue(VALUE_STOPS)}`,
    'gi',
  );
// `password=…`, `token: …`, `"api_key":"…"`, `?signature=…&` — a sensitive key followed by its value. Matches start at a word's
// beginning only (the lookbehind): otherwise a long word costs quadratic time (a 64 KB string took seconds).
const KEY_NAMES = String.raw`(?:(?:x-)?auth(?![\w-])|[\w-]{0,64}(?:pass(?:word)?|secret|token|authorization|cookie|remember|api[-_]?key|signature|credential|private[-_]?key|app[-_]?(?:previous[-_]?)?keys?|encryption[-_]?key|session[-_]?id|jwt|dsn|recovery|cvv|cvc|card[-_]?number|(?:mfa|2fa|two[-_]?factor|verification|sms|auth)[-_]?code)[\w-]{0,64}|[\w-]{0,64}[-_]t?otp[\w-]{0,64}|[\w-]{0,64}(?-i:[a-z](?:Otp|Totp))[\w-]{0,64}|t?otp[\w-]{0,64})`;
const KEY_VALUE = keyValuePattern(KEY_NAMES, String.raw`(?<![\w-])`);
const KEY_QUERY = queryPattern(KEY_NAMES);

// Names with brackets, in text and in a query (`user[api]_key=…`, `user%5Bpassword%5D=…`): the patterns above stop at a bracket.
// A name is one flat run of these characters, brackets included, and starts where the run does (the lookbehind: linear).
const NAME_CHARACTERS = String.raw`\w\p{L}\p{M}\p{N}$\-.+%[\]`;
const MAYBE_BRACKET_NAME = /\[|%5B/i;
const BRACKET_NAME = new RegExp(String.raw`(?<![${NAME_CHARACTERS}])[${NAME_CHARACTERS}]+(?=(?:\\?["'])?\s*[:=])`, 'giu');
// Outside a query the brackets a run starts with are not its name (`[auth]: user` is a log tag, `[info]user[password]` is
// `user[password]`). `[redacted]` in front of a bracket stays: it stands where a masking before this one took the name's start.
const LEADING_TAG = /(?!\[redacted\]\[)\[(?:[^[\]]*\])?|\]/y;
// Takes such a value too: a pattern of the app may have masked only its start (`[redacted]hunter2`).
const BRACKET_TAIL = new RegExp(valueTail(''), 'iy');
const BRACKET_QUERY_TAIL = new RegExp(
  String.raw`=(?!(?:Bearer|Basic)\s|(?:\?|\$\d+)${PLACEHOLDER_END})${queryValue(VALUE_STOPS)}`,
  'iy',
);

function withoutLeadingTags(name: string): string {
  let start = 0;

  LEADING_TAG.lastIndex = 0;
  while (LEADING_TAG.test(name)) start = LEADING_TAG.lastIndex;

  return name.slice(start);
}

/**
 * `text` with the values of names with brackets masked where a step of the name is one of the core's or `isAdded`. It only takes
 * away, and runs after every other masking: a value it takes can hold the next name, whose own value would then stay. The core's
 * `code` counts only where it does without brackets, in a query and before a JSON quote. `inQuery`: the text starts with a
 * query parameter.
 */
function maskBracketNames(text: string, isAdded?: (step: string) => boolean, inQuery = false): string {
  if (!MAYBE_BRACKET_NAME.test(text)) return text;
  let masked = '';
  let done = 0;

  for (const match of text.matchAll(BRACKET_NAME)) {
    const [sent] = match;
    const start = match.index;

    if (start < done) continue;
    const front = text.slice(Math.max(0, start - 5), start);
    const query = (inQuery && start === 0) || /(?:[?&#]|&amp;)$/i.test(front);
    const decoded = sent.replace(/%5B/gi, '[').replace(/%5D/gi, ']');
    const name = query ? decoded : withoutLeadingTags(decoded);

    if (!name.includes('[')) continue;
    const end = start + sent.length;
    // A `;` is the front of a `code` too, as `CODE_PARAM` reads it.
    const codeInQuery = query || front.endsWith(';');
    const coded = codeInQuery || text[end] === '"';
    const parts = steps(name);
    const isCode = coded && parts.some((step) => step.toLowerCase() === 'code');
    const sensitive = parts.some((step) => (step.toLowerCase() !== 'code' && isCoreName(step)) || isAdded?.(step));

    // A harmless name's value is not consumed: a name inside it is still found.
    if (!isCode && !sensitive) continue;
    let replaced: string | undefined;
    let next = end;
    const tail = isCode && codeInQuery ? CODE_TAIL : query ? BRACKET_QUERY_TAIL : undefined;

    if (tail) tail.lastIndex = end;
    if (tail?.test(text)) {
      replaced = `${sent}=${REDACTED}`;
      next = tail.lastIndex;
    } else {
      BRACKET_TAIL.lastIndex = end;
      const value = BRACKET_TAIL.exec(text);

      if (value) {
        replaced = maskValue('', sent, ...value.slice(1));
        next = BRACKET_TAIL.lastIndex;
      }
    }

    if (replaced === undefined) continue;
    masked += text.slice(done, start) + replaced;
    done = next;
  }

  return masked + text.slice(done);
}

/** Replaces the value `KEY_VALUE` or an added name found, keeping the key, the separator, the quotes and a `Bearer ` scheme. */
function maskValue(_match: string, key: string, ...groups: (string | undefined)[]): string {
  const [separator, double, doubleClose, single, singleClose, open, scheme, nested, nestedText, nestedClose] = groups;

  if (nestedText !== undefined) return `${key}${nested}\\"${REDACTED}${nestedClose}`;
  const inner = double ?? single;

  if (inner === undefined) return `${key}${separator}${open ?? ''}${scheme ?? ''}${REDACTED}`;
  const quote = double !== undefined ? '"' : "'";
  const close = (double !== undefined ? doubleClose : singleClose) ?? '';

  return `${key}${separator}${quote}${/^(?:Bearer|Basic)\s+/i.exec(inner)?.[0] ?? ''}${REDACTED}${close}`;
}

// `Authorization: Bearer …` without the key in front (a header value on its own).
const BEARER = /\b(Bearer|Basic)\s+(?!\[redacted\])[\w.~+/=-]+/g;
// `postgres://user:secret@host`, `redis://:secret@host` — the password of a URL, to the last `@` before the first space, `?`, `#`,
// quote or angle bracket: a password with a raw `@` or `/` (`app:p@ss/w0rd@db`) goes whole, and so does a path after `host:port` that
// has an `@` in it (`https://host:8080/@x` — better too much than a rest of a password). It stops at the next `scheme://`, so a
// text of many URLs without an `@` costs linear time. The second alternative is the plain form, for a password with a quote, `?` or
// `#` in it that the first one cannot reach.
const URL_PASSWORD = /(?<![\w+.-])([a-z][\w+.-]*:\/\/[^:\s/@]*:)(?:(?:(?!:\/\/)[^\s?#"'<>])*@|[^@\s/]+@)/gi;
// A password hash as a PHC string — `$argon2id$v=19$m=…$salt$hash`, `$scrypt$…`: never shown, wherever it appears.
const PHC_HASH = /\$(?:argon2(?:id|i|d)|scrypt|pbkdf2(?:-sha\d+)?|bcrypt|2[abxy])\$[\w+/=,.$-]*[\w+/=$-]/g;
// A token of the form `<id>|<secret>` (`marmeon_12|<secret>`): masked like any other token.
const API_TOKEN_WITH_BAR = /\b([a-z0-9_]{0,16}?\d+)\|[A-Za-z0-9]{32,}/g;
// An API token (`marmeon_<40 letters and digits><8 hex>`) under any prefix that ends in `_`: the prefix stays, the rest goes. A
// prefix without `_` is not told from a long word; `Bearer …` and the keys above still catch those in their usual places.
const API_TOKEN = /(?<![A-Za-z0-9_])((?:[a-z0-9_]{0,15}_)?)[A-Za-z0-9]{40}[0-9a-f]{8}(?![A-Za-z0-9])/g;
// A path segment of 32 or more URL-safe characters (`/reset-password/<token>`, a signed link's hash) — kept unless it reads
// like a word or an id (see `looksLikeToken`). Matches start right after a `/` only (no quadratic scan of long words).
const PATH_SEGMENT = /(?<=\/)[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g;
// A JSON Web Token on its own (`eyJ<header>.<payload>.<signature>`, base64url parts): a foreign error message may quote one
// (`JSON.parse`, a header value) without any key in front. Starts at a word's beginning only, so the scan stays linear.
const JWT = /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g;
// Keys of well-known services by their prefix, too short or too regular for `looksLikeBareToken`: GitHub (`ghp_`, `gho_`, `ghu_`,
// `ghs_`, `ghr_`, `github_pat_`), GitLab (`glpat-`), Stripe (`sk_live_`, `sk_test_`, `rk_…`, `whsec_`; a publishable `pk_…` is public), Slack (`xoxb-`, …),
// npm (`npm_`), Google (`AIza`), AWS access key ids (`AKIA…`) and an `APP_KEY` / `APP_PREVIOUS_KEYS` value (`base64:` and 32 bytes).
const PREFIXED_KEY =
  /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,}|npm_[A-Za-z0-9]{36}|AIza[\w-]{35}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|base64:[A-Za-z0-9+/]{43}=)(?![A-Za-z0-9_])/g;
// A free word of 32 or more URL-safe characters that is no path segment (those have `PATH_SEGMENT`) — what a foreign message quotes
// (`Headers.append: "<value>" is an invalid header value`, `invalid input syntax for type uuid: "<value>"`). Kept unless it reads
// like a random base64 string (`looksLikeBareToken`).
const BARE_WORD = /(?<![\w/-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g;
// A string with a URL in it (`scheme://…`): masked as text even under a key that is not sensitive.
const URL_LIKE = /(?<![\w+.-])[a-z][\w+.-]*:\/\//i;
// A private key in PEM form — to its end line, or to the end of the text when that is cut off.
const PEM_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const PARAM_STOPS = String.raw`"'&#`;
// `?code=…`, `&code=…`, `#code=…`, `;code=…` (an OAuth callback, in a query or a fragment; the `;` of an HTML `&amp;code=…` counts too) and `"code":"…"` (a JSON body):
// `code` is no secret name in free text, only here. The value runs to what ends a parameter (`&`, `#`, a quote, whitespace, a closing tag or a closer, see `VALUE_END`) — a comma,
// `;` or `}` is part of it, as the URL parser reads it: taking more of a sentence is the safe side. No lookahead for an already masked
// value: `state=[redacted]abc` must not keep `abc`, and masking `[redacted]` again gives `[redacted]`.
const CODE_PARAM = new RegExp(String.raw`([?&#;]code=)${queryValue(PARAM_STOPS)}`, 'gi');
// The same value behind a name with brackets that holds a `code` (`?user[code]=…`).
const CODE_TAIL = new RegExp(`=${queryValue(PARAM_STOPS)}`, 'iy');
// `state=…` in the same places: it ties a browser to a pending sign-in (an OAuth callback or authorize URL), and a reader of the log
// must not get it. Only as a query parameter — a JSON key or a log field named `state` is ordinary data.
const STATE_PARAM = new RegExp(String.raw`([?&#;]state=)${queryValue(PARAM_STOPS)}`, 'gi');
// The names whose value is masked in a query, beyond the sensitive keys: `code` and `state` (see `isSensitiveQueryName`).
const QUERY_NAME = /^(?:code|state)$/i;
const CODE_JSON = /("code"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|\d+)/gi;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// What every pattern above (and an added name's `name=value`) needs to match at all: a separator (`:` `=`), a `$` (PHC),
// whitespace (`Bearer …`) or a run of 32 URL-safe characters (a token-like segment — and an API token's secret). A text
// without any of them — a request path like `/users/7/edit`, on every request's log line — has nothing to mask: one test
// instead of seven replaces.
const MAYBE_SECRET = /[:=$\s]|[\w-]{32}/;

/** From this length on, upper- and lower-case letters alone make a segment a token (see `looksLikeToken`). */
const LONG_SEGMENT = 40;

/**
 * Whether a long path segment is a secret rather than a name: a hex string (a hash) or a random-looking base64url string. Slugs
 * (`my-long-article-title-2026`, lower case) and UUIDs (ids) stay. From {@link LONG_SEGMENT} characters on — a reset or e-mail
 * change token is 43 (32 random bytes) — upper- and lower-case letters are enough: random base64url has no digit in about 1 of
 * 1,500 tokens and more `-`/`_` than one in eight in about 1 of 480 — the test for shorter segments, which also needs a digit
 * and few separators, would leave those in a log.
 */
function looksLikeToken(segment: string): boolean {
  if (UUID.test(segment)) return false;
  if (/^[0-9a-f]+$/i.test(segment)) return true;
  const mixedCase = /[a-z]/.test(segment) && /[A-Z]/.test(segment);

  if (segment.length >= LONG_SEGMENT) return mixedCase;
  const separators = segment.length - segment.replaceAll(/[-_]/g, '').length;

  return mixedCase && /\d/.test(segment) && separators * 8 <= segment.length;
}

/**
 * Whether a free word (not a path segment) is a secret: mixed case, a digit and few separators — the short-word rule of
 * {@link looksLikeToken} at any length, because a long identifier (`recursivelyTraverseReconnectPassiveEffects`) has no digit. A
 * hex string stays (a digest, a commit, a trace id is no secret by itself; under a key it is masked by the key).
 */
function looksLikeBareToken(word: string): boolean {
  if (!/[a-z]/.test(word) || !/[A-Z]/.test(word) || !/\d/.test(word) || /^[0-9a-f]+$/i.test(word)) return false;
  const separators = word.length - word.replaceAll(/[-_]/g, '').length;

  return separators * 8 <= word.length;
}

/** `text` with the passwords of the URLs in it replaced by `***` — nothing else, so an address stays readable (`db:show`, connection errors). */
export function maskUrlPasswords(text: string): string {
  return text.replace(URL_PASSWORD, '$1***@');
}

/**
 * Text — an error's message and stack, as stored for a failed job — with what looks like a secret replaced: values of
 * sensitive keys (`password=…`, `"token":"…"`, `?signature=…`), bearer credentials, passwords in URLs, password hashes
 * (PHC strings), API tokens, JWTs, keys of well-known services (`ghp_…`, `sk_live_…`, `xoxb-…`, `AKIA…`) and token-like words
 * and path segments (`/reset-password/<token>` in a link, a log line or a `Referer`; a quoted value in a foreign error message).
 * A safety net, not a guarantee: a secret in free text without one of these shapes still shows. It works with the core's list
 * alone — the names and patterns an app adds need the app's {@link Redactor}.
 */
export function redactText(text: string): string {
  try {
    return maskBracketNames(maskText(text));
  } catch (error) {
    // A text too long for the regex engine's stack (a single word of megabytes): all of it goes, never an error from the code that
    // reports an error.
    if (error instanceof RangeError) return REDACTED;
    throw error;
  }
}

function maskText(text: string): string {
  return (
    text
      .replace(PEM_KEY, '[redacted]')
      .replace(CODE_PARAM, '$1[redacted]')
      .replace(STATE_PARAM, '$1[redacted]')
      .replace(CODE_JSON, '$1"[redacted]"')
      .replace(URL_PASSWORD, '$1***@')
      // After the password of a URL: one with a `&secret=` in it (`app:pa&secret=x@db`) must reach `URL_PASSWORD` whole.
      .replace(KEY_QUERY, '$1=[redacted]')
      .replace(PHC_HASH, '[redacted]')
      .replace(API_TOKEN_WITH_BAR, '$1|[redacted]')
      .replace(API_TOKEN, '$1[redacted]')
      .replace(JWT, '[redacted]')
      .replace(PREFIXED_KEY, '[redacted]')
      .replace(PATH_SEGMENT, (segment) => (looksLikeToken(segment) ? '[redacted]' : segment))
      .replace(BARE_WORD, (word) => (looksLikeBareToken(word) ? '[redacted]' : word))
      .replace(KEY_VALUE, maskValue)
      .replace(BEARER, '$1 [redacted]')
  );
}

/** What replaces a redacted value. */
export const REDACTED = '[redacted]';

/** What an encrypted payload (a job with `static encrypted`, a queued mail or listener) is shown as — never its contents. */
export const ENCRYPTED = '[encrypted]';

/** The most of one value (a string, a statement, a body) that is shown or recorded — the rest is cut off. */
export const MAX_ENTRY_BYTES = 64 * 1024;

/** A statement as the `db.query` channel publishes it (`DbQueryMessage`). */
export interface RedactableQuery {
  readonly sql: string;
  readonly parameters: readonly unknown[];
  /** The statement touches a table with secret columns, or ran before the connection knew them all: none of its parameters is shown. */
  readonly secret: boolean;
}

/**
 * What an app adds to the core's lists, in `defineApplication({ redact })`: key names whose values are never shown, and patterns
 * whose matches are replaced in every string. The core's own lists cannot be shortened. See docs/logging.md#patterns-of-your-own.
 */
export interface RedactionAdditions {
  /** Names whose values are never shown — a field, a header, a cookie. Case does not matter. */
  readonly keys?: readonly string[];
  /** Patterns whose matches are replaced by `[redacted]` — a key format of a partner, an IBAN. Kept linear: see `Redactor.addPatterns()`. */
  readonly patterns?: readonly RegExp[];
}

/** The longest part of a refused pattern a message names. */
const SHOWN_PATTERN = 80;

/** Why `pattern` may not be added, or `undefined` when it may. */
function checkPattern(pattern: unknown): string | undefined {
  if (!(pattern instanceof RegExp)) return 'it is not a RegExp';
  if (pattern.flags.includes('y')) return 'it is sticky (`y`), so it only matches at one position';
  if (new RegExp(pattern.source, pattern.flags.replaceAll(/[gy]/g, '')).test('')) return 'it matches the empty string';

  return shapeProblem(pattern.source);
}

// `{2}`, `{2,}`, `{2,5}` at the index (sticky), however long the numbers.
const BRACES = /\{(\d+)(?:(,)(\d*))?\}/y;

/** The reading of a quantifier at `index` in `source`: how long it is, whether it repeats without limit, whether it repeats more than once. */
function quantifierAt(source: string, index: number): { length: number; unbounded: boolean; many: boolean } | undefined {
  const char = source[index];

  if (char === '*' || char === '+') return { length: 1, unbounded: true, many: true };
  if (char === '?') return { length: 1, unbounded: false, many: false };
  if (char !== '{') return undefined;
  BRACES.lastIndex = index;
  const braces = BRACES.exec(source);

  if (!braces) return undefined;
  const [text, min, comma, max] = braces;

  if (comma === undefined) return { length: text.length, unbounded: false, many: Number(min) > 1 };
  if (max === '') return { length: text.length, unbounded: true, many: true };

  return { length: text.length, unbounded: false, many: Number(max) > 1 };
}

/**
 * A reading of the pattern's source for the two shapes that make a match slow: a back-reference, and a repeated group that holds
 * an unbounded repeat (`(a+)+`, `(\w+\s?)*`). A safety net, not a proof: an alternation with overlap (`(a|a)*`) passes.
 */
function shapeProblem(source: string): string | undefined {
  // Per open group: whether it holds a repeat without limit; the first entry is the pattern itself.
  const open: boolean[] = [false];
  // The atom just read is a group that holds such a repeat.
  let previous = false;
  let nested = false;

  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;

    if (char === '\\') {
      const next = source[index + 1];

      if ((next !== undefined && next >= '1' && next <= '9') || (next === 'k' && source[index + 2] === '<'))
        return 'it holds a back-reference';
      index++;
      previous = false;
    } else if (char === '[') {
      index++;
      while (index < source.length && source[index] !== ']') index += source[index] === '\\' ? 2 : 1;
      previous = false;
    } else if (char === '(') {
      open.push(false);
      // `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!` and `(?<name>`: the `?` after the bracket is no quantifier.
      if (source[index + 1] === '?') {
        const kind = source[index + 2];

        if (kind === '<' && source[index + 3] !== '=' && source[index + 3] !== '!')
          index = Math.max(index + 2, source.indexOf('>', index));
        else index += kind === '<' ? 3 : 2;
      }

      previous = false;
    } else if (char === ')') {
      previous = open.length > 1 ? open.pop()! : false;
      if (previous) open[open.length - 1] = true;
    } else {
      const quantifier = quantifierAt(source, index);

      if (quantifier === undefined) {
        previous = false;
        continue;
      }

      if (quantifier.many && previous) nested = true;
      if (quantifier.unbounded) open[open.length - 1] = true;
      index += quantifier.length - 1;
      previous = false;
    }
  }

  return nested ? 'it repeats a group that repeats without limit, which can take exponential time' : undefined;
}

/**
 * The one place that decides what of a value may be shown or recorded — the development error page, the devtools and
 * telemetry. It masks sensitive keys at any depth (the core's list and the names packages add), secrets in text and the
 * parameters of statements on secret columns, shows files and bytes by their size only, and cuts every string at
 * {@link MAX_ENTRY_BYTES}. One per app (`app.container.make(Redactor)`), so the names and patterns an app adds stay its own.
 * See docs/logging.md#what-the-framework-shows-elsewhere.
 */
export class Redactor {
  readonly #keys = new Set<string>();
  #query: RegExp | undefined;
  #text: RegExp | undefined;
  // Copies with `g` of the patterns an app or a package added: the `lastIndex` of the caller's object never counts.
  readonly #patterns: RegExp[] = [];

  /** @internal Built from the app's definition (`defineApplication({ redact })`) and by the container. */
  constructor(additions: RedactionAdditions = {}) {
    this.addKeys(...(additions.keys ?? []));
    this.addPatterns(...(additions.patterns ?? []));
  }

  /** More names whose values are never shown — a cookie's name (`marmeon_session`), a header, a field. Case does not matter. */
  addKeys(...keys: string[]): this {
    for (const key of keys) if (key !== '') this.#keys.add(key.toLowerCase());
    const names = [...this.#keys].map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    this.#text = names.length > 0 ? keyValuePattern(`(?:${names.join('|')})`, String.raw`(?<!\w)`) : undefined;
    this.#query = names.length > 0 ? queryPattern(`(?:${names.join('|')})`) : undefined;

    return this;
  }

  /**
   * More patterns whose matches are replaced by `[redacted]` in every string the redactor sees — also in the strings of a log
   * context, unlike the core's own patterns, which a context passes only when it holds a URL. They add to the core's lists, which
   * cannot be shortened. A pattern that can stall the match is refused with `K15`: a sticky one, one that matches the empty
   * string, one with a back-reference, and a repeated group that repeats without limit (`(a+)+`). See
   * docs/logging.md#patterns-of-your-own.
   * @throws {TypeError} `K15`, before any of the patterns is added.
   */
  addPatterns(...patterns: RegExp[]): this {
    for (const pattern of patterns) {
      const problem = checkPattern(pattern);

      if (problem === undefined) continue;
      const shown =
        pattern instanceof RegExp ? String(pattern) : typeof pattern === 'string' ? JSON.stringify(pattern) : typeof pattern;
      const cut = shown.length > SHOWN_PATTERN ? `${shown.slice(0, SHOWN_PATTERN)}…` : shown;

      throw new TypeError(
        withCode('K15', `The redaction pattern ${cut} is refused: ${problem}. See docs/logging.md#patterns-of-your-own.`),
      );
    }

    for (const pattern of patterns) this.#patterns.push(new RegExp(pattern.source, `${pattern.flags.replaceAll('g', '')}g`));

    return this;
  }

  /**
   * @internal
   * Whether `key` is a name an app or a package added — not one of the core's own list: the exact name, or a step of a name with
   * brackets (`user[iban]`).
   */
  isAddedKey(key: string): boolean {
    return this.#isAdded(key) || (BRACKET.test(key) && steps(key).some((step) => this.#isAdded(step)));
  }

  #isAdded(name: string): boolean {
    return this.#keys.has(name.toLowerCase());
  }

  /** @internal Whether an app or a package added any name. */
  get hasAddedKeys(): boolean {
    return this.#keys.size > 0;
  }

  /** Whether the value under `key` is never shown. */
  isSensitive(key: string): boolean {
    return isCoreName(key) || (BRACKET.test(key) && steps(key).some(isCoreName)) || this.isAddedKey(key);
  }

  /**
   * @internal
   * Whether the value of the query parameter `name` is never shown: a sensitive key ({@link isSensitive}), or `code` / `state` of
   * an OAuth callback in any case. The one owner for every place that records a query by its parameters.
   */
  isSensitiveQueryName(name: string): boolean {
    return this.isSensitive(name) || QUERY_NAME.test(name);
  }

  /** {@link isSensitive} for the own field of an error: its `code` (`ECONNREFUSED`, `23505`) says what failed and stays. */
  #isSensitiveField(key: string, value: unknown): boolean {
    return !(key === 'code' && (typeof value === 'string' || typeof value === 'number')) && this.isSensitive(key);
  }

  /**
   * A log entry's context that may be written — the log path, plain data for any logger:
   *
   * - **by key**, at any depth: the values of sensitive keys ({@link isSensitive}: the core's list and the added names) replaced,
   *   also inside lists, maps and sets; deeper than six levels, a value is written as `[…]`;
   * - **20,000 values** at most in one call, the rest as `[…]`; see docs/logging.md#keeping-secrets-out-of-the-log for what stays;
   * - **errors under any key** as `{ type, message, stack, …own fields }` — the message and stack name the causes
   *   (`: cause`, `caused by: …`), are masked as text ({@link text}) and their own fields are redacted by key; an aggregate
   *   error's errors go to `aggregateErrors`; a string there or as a cause is masked as text like a message;
   * - **URLs** — `URL` objects and strings with one in them (`scheme://…`) — as masked text; dates, buffers and other strings as
   *   they are (otherwise only keys are checked in a context);
   * - a value with a **`toJSON`** inside the context as what it returns, redacted by these rules; `[unserializable]` for that
   *   value alone when it throws. The context itself is written by its own fields, its `toJSON` is not run; neither is an
   *   error's, a list's, a map's or a set's;
   * - the `detail`, `where` and `internalQuery` of a **Postgres error** or a copy of one, which quote values, replaced.
   */
  log(context: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return this.#logObject(context, 0, { left: MAX_VALUES, spareErrors: SPARE_ERRORS });
  }

  #logObject(context: Readonly<Record<string, unknown>>, depth: number, budget: Budget): Record<string, unknown> {
    const entries = Object.entries(context)
      .filter(([key, value]) => !isOwnToJSON(key, value))
      .map(([key, value]) => ({ key, value, hidden: this.isSensitive(key) || quotesRow(context, key, value) }));
    // All places of this level are taken before anything is walked. Errors come first, so that they are among the chosen when
    // there are too many keys, and no large value beside one takes the room for its own fields. A hidden value is not looked
    // at: `instanceof` throws on a revoked proxy.
    const isError = (entry: (typeof entries)[number]): number => Number(!entry.hidden && entry.value instanceof Error);
    const chosen = take(
      entries.toSorted((a, b) => isError(b) - isError(a)),
      budget,
    );
    const written = new Map<string, unknown>();

    for (const { key, value, hidden } of chosen.items)
      written.set(key, hidden ? REDACTED : this.#logValue(value, depth, budget, key));

    const kept = entries.map(({ key }) => key).filter((key) => written.has(key));
    const out = objectFor(kept);

    for (const key of kept) out[key] = written.get(key);
    if (chosen.more) out[CUT] = CUT;

    return out;
  }

  /** The items of a list, each as `show` writes it; those without room in `budget` as one `[…]`. */
  #logList(list: Iterable<unknown>, budget: Budget, show: (item: unknown, key: string) => unknown): unknown {
    if (budget.left === 0) return CUT;
    // All of the room is taken before the first item is walked: what hangs below one item costs no later item its place.
    const { items, more } = take(list, budget);
    const shown = items.map((item, index) => show(item, String(index)));

    if (more) shown.push(CUT);

    return shown;
  }

  /**
   * A query string (without its `?`) masked as text: the core's patterns and the query pass of the app's names run with a `?` in
   * front, so the first parameter counts as a parameter too; the rest of the app's names and its patterns run on the text without
   * it, as on any text.
   * @internal
   */
  queryText(query: string): string {
    try {
      const masked = this.#queried(maskText(`?${query}`));

      return this.#finish(masked.startsWith('?') ? masked.slice(1) : masked, true);
    } catch (error) {
      if (error instanceof RangeError) return REDACTED;
      throw error;
    }
  }

  /**
   * A value inside a log context (`depth`: the level of the object holding it; `key`: what `JSON.stringify` would give its
   * `toJSON`; `converted`: it is what a `toJSON` returned, whose own one JSON does not run again).
   */
  #logValue(value: unknown, depth: number, budget: Budget, key = '', converted = false): unknown {
    // A URL-shaped string under a harmless key (`{ target: 'postgres://u:p@h/db?password=x' }`) is masked like text.
    // The patterns of the app reach every string; the core's own only a URL.
    if (typeof value === 'string')
      return value.includes('://') && URL_LIKE.test(value) ? this.text(value) : this.#appPatterns(value);
    // A function counts only with a `toJSON`: JSON writes it like an object then.
    const callable = typeof value === 'function';

    if (value === null || (typeof value !== 'object' && !callable)) return value;
    if (!callable) {
      if (depth >= MAX_DEPTH) return CUT;
      // An error directly in the context gets its type, message and stack with no room left too, the first few of them.
      if (value instanceof Error)
        return budget.left > 0 || (depth === 0 && budget.spareErrors-- > 0)
          ? this.#logError(value, depth + 1, budget, new Set())
          : CUT;
      if (Array.isArray(value) || value instanceof Set)
        return this.#logList(value as Iterable<unknown>, budget, (item, index) => this.#logValue(item, depth + 1, budget, index));
      if (value instanceof Map) {
        if (budget.left === 0) return CUT;
        // Read whole: whether a field is hidden depends on the others (a Postgres error's `routine`).
        const fields = objectFromEntries(value);

        // Entries whose keys become the same text (`[object Object]`) were read too, each time something refers to the map.
        budget.left = Math.max(0, budget.left - (value.size - Object.keys(fields).length));

        return this.#logObject(fields, depth + 1, budget);
      }

      // A URL is text with a query (`?token=…`) and a path (`/reset-password/<token>`): masked like text, never written as it is.
      if (value instanceof URL) return this.text(String(value));
      if (value instanceof URLSearchParams) return this.queryText(String(value));
      // Buffers, typed arrays and plain dates: written as they are (bytes, or the date's own text).
      if (isPlainBytes(value) || isPlainDate(value)) return value;
    }

    if (!converted) {
      try {
        const { toJSON } = value as { toJSON?: unknown };

        // Run once, here: what it returns is redacted, and a throw costs this value alone.
        if (typeof toJSON === 'function')
          return callable && depth >= MAX_DEPTH ? CUT : this.#logValue(toJSON.call(value, key), depth, budget, key, true);
      } catch {
        return UNSERIALIZABLE;
      }
    }

    // A function that a `toJSON` returned is dropped: JSON writes nothing there, and would run a `toJSON` of the function's own.
    if (callable) return converted ? undefined : value;

    // JSON writes a boxed primitive as its primitive and raw JSON as its text, neither by its fields.
    const primitive = unboxed(value);

    if (primitive !== undefined) return this.#logValue(primitive, depth, budget);
    // A string in raw JSON may be a URL with a password: it passes the rules for strings.
    if (isRawJSON(value)) return value.rawJSON.startsWith('"') ? this.#logValue(JSON.parse(value.rawJSON), depth, budget) : value;

    return budget.left === 0 ? CUT : this.#logObject(value as Record<string, unknown>, depth + 1, budget);
  }

  /** An error as a logger writes it: its type, message and stack with the causes', masked; its own fields redacted by key. */
  #logError(error: Error, depth: number, budget: Budget, seen: Set<Error>): Record<string, unknown> {
    seen.add(error);
    const causes: Error[] = [];

    for (
      let cause = error.cause;
      cause instanceof Error && !causes.includes(cause) && cause !== error && causes.length < MAX_CAUSES;
      cause = cause.cause
    )
      causes.push(cause);
    const constructor = (error as { constructor?: unknown }).constructor;
    const out: Record<string, unknown> = {
      type: typeof constructor === 'function' && constructor.name !== '' ? constructor.name : error.name,
      // Each one masked on its own: a value is masked up to the next space, which would take the `: ` joining them along.
      message: [error, ...causes].map((item) => this.text(String(item.message))).join(': '),
      stack: [error, ...causes].map((item) => this.text(item.stack ?? `${item.name}: ${item.message}`)).join('\ncaused by: '),
    };
    const nested = (value: unknown, key: string): unknown =>
      value instanceof Error
        ? seen.has(value) || depth >= MAX_DEPTH || budget.left === 0
          ? CUT
          : this.#logError(value, depth + 1, budget, seen)
        : this.#logValue(value, depth, budget, key);
    // Where an error's message sits (a cause, an aggregate's item), a string is a message too: masked as text, not only when it is a URL.
    const asMessage = (value: unknown, key: string): unknown => {
      // Also a string that a `toJSON` returns.
      const shown = typeof value === 'string' ? value : nested(value, key);

      return typeof shown === 'string' ? this.text(shown) : shown;
    };
    const errors = (error as { errors?: unknown }).errors;

    budget.left = Math.max(0, budget.left - ERROR_VALUES * (causes.length + 1));
    // The error's own fields (`code`, `constraint`) take their room before the errors of an aggregate and the cause are walked.
    const fields = take(
      Object.entries(error).filter(
        ([key, value]) =>
          !(
            key in out ||
            key === 'cause' ||
            (Array.isArray(errors) && (key === 'errors' || key === 'aggregateErrors')) ||
            isOwnToJSON(key, value)
          ),
      ),
      budget,
    );

    if (Array.isArray(errors)) out.aggregateErrors = this.#logList(errors, budget, asMessage);
    // A cause that is no error is not in the message: written as a field.
    if (error.cause !== undefined && !(error.cause instanceof Error))
      out.cause = this.isSensitive('cause') ? REDACTED : asMessage(error.cause, 'cause');
    for (const [key, value] of fields.items)
      out[key] = this.#isSensitiveField(key, value) || quotesRow(error, key, value) ? REDACTED : nested(value, key);
    if (fields.more) out[CUT] = CUT;

    return out;
  }

  /** `text` with the matches of the added patterns replaced. */
  #appPatterns(text: string): string {
    let masked = text;

    // A match of length 0 (a lookaround) has nothing to hide.
    for (const pattern of this.#patterns) masked = masked.replace(pattern, (match) => (match === '' ? match : REDACTED));

    return masked;
  }

  /** The added names as URL query parameters (see `queryPattern`). */
  #queried(masked: string): string {
    return this.#query ? masked.replace(this.#query, '$1=[redacted]') : masked;
  }

  /** What the app adds to a text the core has masked: the added names' values and patterns' matches, cut at {@link MAX_ENTRY_BYTES}. */
  #finish(masked: string, inQuery = false): string {
    // `queryText` has run the query pass, with the `?` in front that it needs.
    const queried = inQuery ? masked : this.#queried(masked);
    const named = this.#appPatterns(this.#text ? queried.replace(this.#text, maskValue) : queried);
    const added = this.#keys.size > 0 ? (step: string) => this.#isAdded(step) : undefined;

    return truncate(maskBracketNames(named, added, inQuery));
  }

  /**
   * `text` without what looks like a secret ({@link redactText}, the added names' values and the added patterns' matches), cut at
   * {@link MAX_ENTRY_BYTES}.
   */
  text(text: string): string {
    if (this.#patterns.length === 0 && text.length <= MAX_ENTRY_BYTES && !MAYBE_SECRET.test(text)) return text;
    try {
      return this.#finish(maskText(text));
    } catch (error) {
      // As in `redactText`: the added names' pattern or an app's pattern may overflow on a huge value; nothing of it stays.
      if (error instanceof RangeError) return REDACTED;
      throw error;
    }
  }

  /**
   * A copy of `value` that may be shown: sensitive keys' values replaced at any depth, strings masked ({@link text}), files
   * and bytes as their size only, errors as name, message and stack. Plain data comes out — safe for `JSON.stringify`.
   * In a copy of a Postgres error, `detail`, `where` and `internalQuery`, which quote values, are replaced too.
   */
  value(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') return this.text(value);
    if (value === null || typeof value !== 'object')
      return typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function' ? String(value) : value;
    if (depth >= 8) return '[…]';
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    if (value instanceof URL) return this.url(value.href);
    if (value instanceof URLSearchParams) return this.queryText(String(value));
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      const name = (value as { name?: unknown }).name;

      return `[${typeof name === 'string' ? `file ${this.text(name)}, ` : ''}${value.size} bytes${value.type ? `, ${value.type}` : ''}]`;
    }

    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return `[${value.byteLength} bytes]`;
    if (value instanceof Error)
      return { name: value.name, message: this.text(value.message), ...(value.stack ? { stack: this.text(value.stack) } : {}) };
    if (value instanceof Map) return this.value(objectFromEntries(value), depth);
    if (value instanceof Set || Array.isArray(value))
      return [...(value as Iterable<unknown>)].slice(0, 1000).map((item) => this.value(item, depth + 1));
    const entries = Object.entries(value);
    const out = objectFor(entries.map(([key]) => key));

    for (const [key, entry] of entries)
      out[key] = this.isSensitive(key) || quotesRow(value, key, entry) ? REDACTED : this.value(entry, depth + 1);

    return out;
  }

  /**
   * Headers that may be shown: the values of sensitive ones (`cookie`, `authorization`, `set-cookie`, `x-xsrf-token`) replaced.
   * A header given more than once (Node's `IncomingHttpHeaders`: `set-cookie` as a list) is shown as one, its values joined.
   * `urlPatterns` names, by lower-case header name, the route pattern of a header that holds a URL of this app (`referer`:
   * `/invite/:code`): its value is masked as {@link url} does it, so a sensitive parameter in the path goes too.
   */
  headers(
    headers: Headers | Iterable<readonly [string, string]> | Readonly<Record<string, string | readonly string[] | undefined>>,
    urlPatterns?: Readonly<Record<string, string | undefined>>,
  ): Record<string, string> {
    const entries =
      headers instanceof Headers || Symbol.iterator in headers
        ? [...(headers as Iterable<readonly [string, string]>)]
        : Object.entries(headers);
    const out: Record<string, string> = {};

    for (const [name, value] of entries) {
      if (value === undefined) continue;
      if (this.isSensitive(name)) {
        out[name] = REDACTED;
        continue;
      }

      const joined = typeof value === 'string' ? value : value.join(', ');
      const pattern = urlPatterns?.[name.toLowerCase()];

      out[name] = pattern === undefined ? this.text(joined) : this.url(joined, pattern);
    }

    return out;
  }

  /** A statement that may be shown: with `secret`, no parameter at all; otherwise each one masked like any value. */
  query(query: RedactableQuery): { sql: string; parameters: unknown[] } {
    return {
      sql: this.text(query.sql),
      parameters: query.secret
        ? query.parameters.map(() => REDACTED)
        : query.parameters.map((parameter) => this.value(parameter)),
    };
  }

  /**
   * A queued payload that may be shown: an encrypted one (a job with `static encrypted`, a queued mail or listener — it may
   * carry tokens or signed links) only as {@link ENCRYPTED}, never its contents; any other masked like a value.
   * @internal
   */
  payload(payload: unknown, encrypted: boolean): unknown {
    return encrypted ? ENCRYPTED : this.value(payload);
  }

  /**
   * A request's path that may be shown: the segments of sensitive route parameters (`/reset-password/:token` →
   * `/reset-password/[redacted]`) replaced — by the route's pattern, when it has one — then masked as text (token-like
   * segments of unmatched paths too). A pattern that does not line up with the path (wildcards) gives the pattern itself.
   */
  path(path: string, pattern?: string): string {
    if (pattern !== undefined) {
      const names = pattern.split('/');
      const parts = path.split('/');
      const sensitive = (segment: string) => segment.startsWith(':') && this.isSensitive(parameterName(segment));

      if (names.some(sensitive)) {
        if (names.length !== parts.length || names.some((segment) => segment.includes('*'))) return pattern;

        return this.text(names.map((segment, index) => (sensitive(segment) ? REDACTED : parts[index]!)).join('/'));
      }
    }

    return this.text(path);
  }

  /**
   * A URL that may be shown: its path as {@link path} does it, its query string as text (`?token=…` masked), no fragment. The host
   * of a URL that leaves this app stays visible — absolute (`https://other.example/…`) or protocol-relative (`//other.example/…`,
   * also written with backslashes), so an open redirect does not read as a local path; userinfo never does. A URL
   * without a host (`javascript:…`) keeps its scheme and shows the rest as text.
   */
  url(url: string, pattern?: string): string {
    // What the URL parser ignores: leading C0 controls and spaces, tabs and line breaks anywhere.
    let start = 0;

    while (start < url.length && url.charCodeAt(start) <= 0x20) start++;
    const cleaned = url.slice(start).replace(/[\t\n\r]/g, '');
    const scheme = /^[a-z][a-z\d+.-]*:/i.test(cleaned);
    let parsed: URL;

    try {
      // Without a base, `http:evil.example/x` is the other site's, as a browser reads it — not a path on this one.
      parsed = scheme && pattern === undefined ? new URL(cleaned) : new URL(cleaned, 'http://localhost');
    } catch {
      return this.text(url);
    }

    let origin = '';

    if (scheme) {
      if (parsed.host === '') return `${parsed.protocol}${this.text(parsed.pathname + parsed.search)}`;
      origin = `${parsed.protocol}//${parsed.host}`;
    } else if (/^[\\/]{2}/.test(cleaned)) {
      origin = `//${parsed.host}`;
    }

    return `${origin}${this.path(parsed.pathname, pattern)}${parsed.search.length > 1 ? this.text(parsed.search) : ''}`;
  }

  /**
   * `value` (plain data, as {@link value} gives it) made to fit `maxBytes` of JSON — what one recorded entry may take:
   * long strings and lists are shortened step by step; if even that is too much, a preview of its JSON is all that stays.
   * @internal
   */
  fit(value: unknown, maxBytes = MAX_ENTRY_BYTES): unknown {
    const json = JSON.stringify(value) ?? 'null';
    const bytes = Buffer.byteLength(json);

    if (bytes <= maxBytes) return value;
    for (const limit of [8192, 1024, 128]) {
      const shortened = shorten(value, limit);

      if (Buffer.byteLength(JSON.stringify(shortened) ?? 'null') <= maxBytes) return shortened;
    }

    return { cut: `${bytes} bytes`, preview: json.slice(0, Math.max(0, Math.floor(maxBytes / 2) - 64)) };
  }
}

/**
 * An object to assign `keys` to, without the room below a numeric key that assigning them to `{}` reserves. Assigned, not
 * defined: a `__proto__` becomes the prototype, not a key.
 */
function objectFor(keys: readonly string[]): Record<string, unknown> {
  return objectFromEntries(keys.filter((key) => key !== '__proto__').map((key) => [key, undefined]));
}

/** Left out of a copy: `JSON.stringify` would run it there a second time, and it writes no function anyway. */
function isOwnToJSON(key: string, value: unknown): boolean {
  return key === 'toJSON' && typeof value === 'function';
}

/** A buffer or typed array that writes itself: one with a `toJSON` of the app's own is redacted like any other object. */
function isPlainBytes(value: object): boolean {
  if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) return false;
  try {
    const { toJSON } = value as { toJSON?: unknown };

    return typeof toJSON !== 'function' || toJSON === Buffer.prototype.toJSON;
  } catch {
    return false;
  }
}

// Node has it; TypeScript's library does not declare it yet.
const { isRawJSON } = JSON as unknown as { isRawJSON(value: unknown): value is { readonly rawJSON: string } };

/**
 * The primitive inside a boxed one (`Object('a')`, `Object(5n)`); `undefined` for any other value. By the built-in `valueOf`, which
 * runs no code of the app's own.
 */
function unboxed(value: object): string | number | boolean | bigint | undefined {
  if (types.isStringObject(value)) return String.prototype.valueOf.call(value);
  if (types.isNumberObject(value)) return Number.prototype.valueOf.call(value);
  if (types.isBooleanObject(value)) return Boolean.prototype.valueOf.call(value);
  if (types.isBigIntObject(value)) return BigInt.prototype.valueOf.call(value);

  return undefined;
}

/** A `Date` that writes itself: a subclass, or one with a property of the app's own (a `toISOString`), is redacted like any other. */
function isPlainDate(value: object): boolean {
  return Object.getPrototypeOf(value) === Date.prototype && Reflect.ownKeys(value).length === 0;
}

/** `:token{[a-z]+}?` → `token`. */
function parameterName(segment: string): string {
  return /^:([\w-]+)/.exec(segment)?.[1] ?? segment.slice(1);
}

/** Plain data with every string longer than `limit` cut and every list longer than 100 items shortened. */
function shorten(value: unknown, limit: number, depth = 0): unknown {
  if (typeof value === 'string')
    return value.length <= limit ? value : `${value.slice(0, limit)}… [cut: ${value.length - limit} more characters]`;
  if (value === null || typeof value !== 'object' || depth > 16) return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 100).map((item) => shorten(item, limit, depth + 1));

    return value.length > 100 ? [...items, `… [cut: ${value.length - 100} more items]`] : items;
  }

  return objectFromEntries(Object.entries(value).map(([key, entry]) => [key, shorten(entry, limit, depth + 1)]));
}

/** `text` cut at {@link MAX_ENTRY_BYTES} (UTF-16 units — close enough to bytes for a limit), saying how much was left out. */
function truncate(text: string): string {
  return text.length <= MAX_ENTRY_BYTES
    ? text
    : `${text.slice(0, MAX_ENTRY_BYTES)}… [cut: ${text.length - MAX_ENTRY_BYTES} more characters]`;
}

/**
 * An error as text for storage (a failed job's `exception`): name, message, stack and the error's own properties and
 * causes — redacted like a log entry by `redactor` ({@link Redactor.log} for properties, {@link Redactor.text} for the text, cut
 * at {@link MAX_ENTRY_BYTES}). Pass the app's (`app.container.make(Redactor)`), so the names its packages add — the session's
 * cookie — and the patterns the app added are masked too. Never throws: an error whose fields cannot be read is described by its
 * class and message alone.
 */
export function describeError(error: unknown, redactor: Redactor): string {
  try {
    return fullDescription(error, redactor);
  } catch {
    return redactor.text(`${thrownName(error)}: ${messageOf(error)}`);
  }
}

function fullDescription(error: unknown, redactor: Redactor): string {
  if (!(error instanceof Error))
    return redactor.text(typeof error === 'string' ? error : safeJson(redactor.log({ value: error }).value));
  const parts: string[] = [];
  const codes = new Map<string, string>();
  const nonce = crypto.randomUUID();
  let current: unknown = error;

  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    const own = Object.fromEntries(Object.entries(current).filter(([key]) => key !== 'cause'));
    // The error's own `code` (`EAUTH`, `23505`) says what failed and stays, unlike a `code` in a log context or in text: it
    // passes the masking of the whole text as a placeholder. A string is masked by itself: it may hold a URL or a key all the same.
    const shown = redactor.log(own);

    if (typeof own.code === 'string' || typeof own.code === 'number') {
      const code = typeof own.code === 'string' ? truncate(redactor.text(own.code)) : own.code;

      delete shown.code;
      shown[`@@code-${nonce}-${depth}@@`] = '@@';
      codes.set(`"@@code-${nonce}-${depth}@@":"@@"`, `"code":${JSON.stringify(code)}`);
    }

    const properties = Object.keys(own).length > 0 ? `\n${safeJson(shown)}` : '';

    parts.push(`${depth > 0 ? 'Caused by: ' : ''}${current.stack ?? `${current.name}: ${current.message}`}${properties}`);
    current = current.cause;
  }

  if (current !== undefined && !(current instanceof Error))
    parts.push(`Caused by: ${typeof current === 'string' ? current : safeJson(redactor.log({ value: current }).value)}`);
  let masked = redactor.text(parts.join('\n'));

  for (const [placeholder, code] of codes) masked = masked.replace(placeholder, () => code);

  return masked;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The redactor an app's definition asks for: the core's lists and the `redact` additions. @internal */
export function redactorFor(definition: { readonly redact?: RedactionAdditions }): Redactor {
  return new Redactor(definition.redact);
}

// The apps whose redactor is being asked: its factory or `text()` may log, a failing `log` subscriber is masked here too, and
// asking again would nest until the stack overflows. That inner warning of the same app uses the definition's rules, so names
// added later with `addKeys()` are missing there. Per app, so that one app's lookup leaves another's redactor in use.
const askedApps = new WeakSet<object>();

/**
 * `text` masked for a message about a failure of the app's code, wherever the app stands: by its redactor, else by the one of its
 * definition, else by the core's lists. Never throws. @internal
 */
export function maskedFor(app: Pick<Application, 'container' | 'definition'> | undefined, text: string): string {
  const own = (): Redactor | undefined => {
    // Only a bound one: an unbound class would be built with the core's lists alone and lose the definition's additions.
    return app?.container.has(Redactor) ? app.container.make(Redactor) : undefined;
  };
  const ofDefinition = () => (app ? redactorFor(app.definition) : undefined);

  if (app && !askedApps.has(app)) {
    askedApps.add(app);
    try {
      const masked = maskedBy(own, text);

      if (masked !== undefined) return masked;
    } finally {
      askedApps.delete(app);
    }
  }

  // SECURITY: `text` is never returned unmasked.
  return maskedBy(ofDefinition, text) ?? maskedBy(() => new Redactor(), text) ?? REDACTED;
}

/** What the redactor makes of `text`; nothing when there is none or it fails. */
function maskedBy(redactor: () => Redactor | undefined, text: string): string | undefined {
  try {
    const found: unknown = redactor();

    const masked: unknown = (found as Redactor | undefined)?.text(text);

    // A rejection nobody handles would end the process.
    if (types.isPromise(masked)) Promise.prototype.then.call(masked, undefined, () => {});

    // A `text()` of the app's own may answer with no string.
    return typeof masked === 'string' ? masked : undefined;
  } catch {
    return undefined;
  }
}
