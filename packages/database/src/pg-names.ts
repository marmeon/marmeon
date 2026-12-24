import { Buffer } from 'node:buffer';

/**
 * How Postgres cuts a name. It keeps the first 63 bytes of it in the encoding of the database (never half a character), so two names
 * are one name to the server exactly when their cuts are equal — and what a cut is depends on `server_encoding`, which the metadata
 * learns once per database. Exact here: UTF8, the encodings of one byte per letter, and SQL_ASCII (which cuts at the byte). Any other
 * encoding, and an encoding that is not known, is judged by the longest a letter can be in it: two names are one when a cut that
 * long a letter allows could make them one — so a refusal may come where the server would have kept both, never the other way.
 */
const LIMIT = 63;

const SINGLE_BYTE = new Set([
  ...Array.from({ length: 10 }, (_, index) => `LATIN${index + 1}`),
  'ISO_8859_5',
  'ISO_8859_6',
  'ISO_8859_7',
  'ISO_8859_8',
  'KOI8R',
  'KOI8U',
  'WIN866',
  'WIN874',
  ...Array.from({ length: 9 }, (_, index) => `WIN125${index}`),
]);

/** The longest a letter is in the encodings with more than one byte (`pg_wchar_table`); a letter of ASCII takes one byte in every one of them. */
const LONGEST: Readonly<Record<string, number>> = {
  EUC_JP: 3,
  EUC_JIS_2004: 3,
  EUC_CN: 3,
  EUC_KR: 3,
  EUC_TW: 4,
  MULE_INTERNAL: 4,
};

type Cut = { exact: (name: string) => string } | { longest: number };

function cutOf(encoding: string | undefined): Cut {
  if (encoding === 'UTF8') return { exact: (name) => cutBytes(name, LIMIT) };
  if (encoding !== undefined && SINGLE_BYTE.has(encoding)) return { exact: (name) => [...name].slice(0, LIMIT).join('') };
  if (encoding === 'SQL_ASCII') return { exact: (name) => Buffer.from(name).subarray(0, LIMIT).toString('latin1') };

  return { longest: (encoding !== undefined ? LONGEST[encoding] : undefined) ?? 4 };
}

/** `name` cut to at most `bytes` UTF-8 bytes at a letter boundary. */
export function cutBytes(name: string, bytes: number): string {
  const encoder = new TextEncoder();
  let used = 0;
  let kept = '';

  for (const character of name) {
    used += encoder.encode(character).length;
    if (used > bytes) break;
    kept += character;
  }

  return kept;
}

/** The most bytes a name can take in an encoding whose letters are at most `longest` bytes long. */
const mostBytes = (letters: readonly string[], longest: number) =>
  letters.reduce((sum, letter) => sum + (letter.codePointAt(0)! < 128 ? 1 : longest), 0);

/** The letters of the first cut a name can have, at the least: no cut keeps fewer. */
const keptAtLeast = (longest: number) => Math.floor(LIMIT / longest);

/**
 * Whether Postgres may read two names as one. `caseless` compares after the cut and folds case then (a raw word is folded by the server;
 * folding can change a name's length in bytes, so it is never done before the cut).
 */
export function samePgName(a: string, b: string, encoding: string | undefined, caseless = false): boolean {
  const fold = (name: string) => (caseless ? name.toLowerCase() : name);
  const cut = cutOf(encoding);

  if ('exact' in cut) return fold(cut.exact(a)) === fold(cut.exact(b));
  const [x, y] = [[...a], [...b]];
  const same = (p: readonly string[], q: readonly string[]) =>
    p.length === q.length && p.every((letter, index) => fold(letter) === fold(q[index]!));
  const least = keptAtLeast(cut.longest);
  const [kept, long] = [x, y].map((letters) => mostBytes(letters, cut.longest) <= LIMIT);

  // A name that is surely whole is one of the cuts of the other only if it starts it and is a length a cut can have.
  if (kept && long) return same(x, y);
  if (kept || long) {
    const [whole, other] = kept ? [x, y] : [y, x];

    return whole.length >= least && same(whole, other.slice(0, whole.length));
  }

  return x.length >= least && y.length >= least && same(x.slice(0, least), y.slice(0, least));
}

/**
 * Whether Postgres may cut `name`, so that the column of a result is not named as written. Where the encoding is not known, a
 * letter outside ASCII counts with the most bytes any encoding gives it.
 */
export function pgMayCut(name: string, encoding: string | undefined): boolean {
  const cut = cutOf(encoding);

  if ('longest' in cut) return mostBytes([...name], cut.longest) > LIMIT;

  return encoding === 'SQL_ASCII' ? Buffer.byteLength(name) > LIMIT : cut.exact(name) !== name;
}

/** What every cut of a name starts with, folded: a word of raw SQL that holds it may be the name. */
export function pgNamePrefix(name: string, encoding: string | undefined): string {
  const cut = cutOf(encoding);

  return ('exact' in cut ? cut.exact(name) : [...name].slice(0, keptAtLeast(cut.longest)).join('')).toLowerCase();
}

/**
 * The name of the related side of a table's relation to itself: `<table>__<n>`, which the server keeps whole and tells from every
 * other name of the query. The table part is shortened to leave room for the number in the encoding of the database (or for the longest
 * letters any encoding has, where it is not known), and to 63 bytes in UTF-8 as well.
 */
export function pgSelfAlias(table: string, suffix: string, encoding: string | undefined): string {
  const cut = cutOf(encoding);
  const room = LIMIT - suffix.length;
  const part =
    'exact' in cut
      ? encoding === 'UTF8' || encoding === 'SQL_ASCII'
        ? cutBytes(table, room)
        : [...table].slice(0, room).join('')
      : [...table].slice(0, Math.floor(room / cut.longest)).join('');

  return cutBytes(part, room) + suffix;
}
