/**
 * The text of the app's own SQL. What stands between its parts goes into the statement as it is, so it is read here before:
 * nothing of it may reach into a part or past the piece (a comment, a quote, a bracket left open), and nothing of it may be a
 * parameter that nobody binds.
 */
import { endsMysqlDashes } from '../compiler-text.ts';
import type { Driver } from '../schema/blueprint.ts';

const NOT_SENT = 'so the query was not sent';
const AS_VALUE = 'A text can also be passed as a value, ${text}.';

/**
 * The texts of a template, copied. A tag gets a frozen array with a frozen `raw` beside it that no loop over it finds; a list,
 * what JSON gives, and an array put together by a mistake are none. Code that builds one on purpose is not stopped.
 */
export function templateTexts(strings: unknown, parts: number): readonly string[] {
  const raw = Array.isArray(strings) ? Object.getOwnPropertyDescriptor(strings, 'raw') : undefined;

  if (!Array.isArray(strings) || !raw || raw.enumerable || !Array.isArray(raw.value) || !isFrozen(strings, raw.value))
    throw new TypeError(
      'sql is a tag: write sql`…`, never sql(…). A text that is put together would be SQL of whoever wrote it.',
    );
  // Read once: what is checked is what is written.
  const texts: readonly unknown[] = Array.from(strings);

  if (texts.length !== parts + 1) throw new TypeError('sql`…` got another number of parts than its text has places for.');

  return texts.map((text) => {
    // An escape that JavaScript does not know, such as `\x`, has no text.
    if (typeof text !== 'string') throw new TypeError('The text of sql`…` holds an escape sequence that JavaScript cannot read.');
    if (text.includes('\0') || !text.isWellFormed())
      throw new TypeError('The text of sql`…` cannot hold NUL or half a surrogate pair.');

    return text;
  });
}

const isFrozen = (...lists: readonly object[]) => lists.every((list) => Object.isFrozen(list));

/** The white space the databases read. What else JavaScript takes for it, such as U+00A0, is a letter of a name to them. */
const SPACE = String.raw`[ \t\n\r\f\v]`;
/** What a name goes on with, so that no word starts or ends beside it. */
const LETTER = String.raw`[\w$\u0080-\uffff]`;
const LETTER_BEFORE = new RegExp(LETTER);

type Open = 'quote' | 'comment';
/** Ends in a name, which `$` goes on with. Not in a number: `1$$` opens a dollar quote. */
const NAME_BEFORE = /(?<![\w$\u0080-\uffff])[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*$/;

const refuse = (what: string): never => {
  throw new TypeError(`${what}, ${NOT_SENT}.`);
};

/** Refuses a text that would be read as something else than its author sees. `false` stands for the end of the piece. */
function checkClosed(open: Open | undefined, part: number | false): void {
  if (!open) return;
  const where = part === false ? 'The text of sql`…` ends' : `Part ${part} of sql\`…\` stands`;

  if (open === 'comment') refuse(`${where} inside a comment, which would swallow what follows: close it, or end its line before`);
  throw new TypeError(
    `${where} inside quotes, ${NOT_SENT}. ${part === false ? 'Close them.' : 'Take the quotes away: a value is always sent as a parameter.'}`,
  );
}

/** What each database reads otherwise than the others. */
const READS: Readonly<Record<Driver, { quotes: string; line: RegExp; nested: boolean; placeholder: RegExp | undefined }>> = {
  sqlite: { quotes: `'"\``, line: /\n/g, nested: false, placeholder: /[?:@#]/ },
  // A carriage return ends a line comment too. `?` is an operator of jsonb.
  pgsql: { quotes: `'"`, line: /[\n\r]/g, nested: true, placeholder: undefined },
  mysql: { quotes: `'"\``, line: /\n/g, nested: false, placeholder: /\?/ },
};

/** The index behind the quoted text that opens at `start`, or -1 where it stays open. */
function endOfQuoted(text: string, start: number, quote: string, written: boolean): number {
  for (let at = start + 1; at < text.length; at++) {
    if (text[at] !== quote) continue;
    // The databases, and settings of one, differ in whether it escapes the quote: with none there, all read the same end.
    if (!written && quote !== '`' && text[at - 1] === '\\')
      throw new TypeError(
        `The text of sql\`…\` has a backslash before a quote, which the databases read differently, ${NOT_SENT}. Double the quote ('it''s'). ${AS_VALUE}`,
      );
    if (text[at + 1] !== quote) return at + 1;
    at++;
  }

  return -1;
}

/** The index behind the block comment that opens at `start`, or -1 where it stays open. */
function endOfComment(text: string, start: number, nested: boolean): number {
  let depth = 1;

  for (let at = start + 2; at < text.length; at++) {
    if (text.startsWith('*/', at)) {
      at++;
      if (--depth === 0) return at + 1;
    } else if (nested && text.startsWith('/*', at)) {
      at++;
      depth++;
    }
  }

  return -1;
}

/**
 * Refuses a piece whose text does not keep to itself on this database, and returns what of it is code: its texts with a space
 * for each comment and each part, and a `'` for each string and quoted name. Each part and the end have to be reached outside of quotes,
 * comments and with every bracket closed that was opened, so a condition beside the piece stays one.
 *
 * `written` reads the text of a finished statement or part once more, whose pieces of the app have passed: a name the builder
 * quoted may end in a backslash.
 */
export function checkSql(texts: readonly string[], driver: Driver, written?: 'written'): string {
  const { quotes, line, nested, placeholder } = READS[driver];
  let code = '';
  let brackets = 0;

  for (const [index, text] of texts.entries()) {
    let open: Open | undefined;
    let at = 0;

    while (at < text.length) {
      const char = text[at]!;
      const quoted = quotes.includes(char) || (char === '[' && driver === 'sqlite');
      let end: number | undefined;

      if (quoted) {
        // SQLite quotes a name with brackets too.
        end = char === '[' ? text.indexOf(']', at) + 1 || -1 : endOfQuoted(text, at, char, written !== undefined);
        if (end < 0) open = 'quote';
      } else if (text.startsWith('/*', at)) {
        if (driver === 'mysql' && text[at + 2] === '!')
          refuse('The text of sql`…` has a `/*!` comment, which MySQL runs or skips by its version');
        end = endOfComment(text, at, nested);
        if (end < 0) open = 'comment';
      } else if (isLineComment(text, at, driver)) {
        line.lastIndex = at;
        end = line.exec(text) ? line.lastIndex : -1;
        if (end < 0) open = 'comment';
      }

      if (open) break;
      if (end !== undefined) {
        // A comment is a space to the database, a string or a quoted name is not.
        code += quoted ? "'" : ' ';
        at = end;
        continue;
      }

      if (char === ';') refuse('The text of sql`…` holds a semicolon, and a query is one statement');
      // `$1`, a dollar quote and a name of SQLite's parameters; inside a name it is a letter.
      if (placeholder?.test(char) || (char === '$' && !NAME_BEFORE.test(code)))
        throw new TypeError(
          `The text of sql\`…\` holds ${JSON.stringify(char)} where the database reads a parameter or a quote, ${NOT_SENT}. Write a value as \${value}, which binds it.`,
        );
      if (char === '(') brackets++;
      else if (char === ')' && --brackets < 0) refuse('The text of sql`…` closes a bracket it did not open');
      // SQLite takes it for a space where a word would begin, and for a letter inside one.
      code += driver === 'sqlite' && char === '\ufeff' && !LETTER_BEFORE.test(code.slice(-1)) ? ' ' : char;
      at++;
    }

    checkClosed(open, index === texts.length - 1 ? false : index + 1);
    code += ' ';
  }

  if (brackets) refuse('The text of sql`…` leaves a bracket open');
  if (texts.length === 1 && new RegExp(`^${SPACE}*$`).test(code)) refuse('The text of sql`…` is empty');

  return code;
}

function isLineComment(text: string, at: number, driver: Driver): boolean {
  if (driver === 'mysql' && text[at] === '#') return true;
  if (!text.startsWith('--', at)) return false;

  return driver !== 'mysql' || endsMysqlDashes(text.charCodeAt(at + 2));
}

/**
 * What the database reads as the position of a selected column in a group or an order: a bare whole number. It catches a
 * mistake and promises nothing, since `1 + 0` and other forms say a position to some databases too.
 */
export const isPosition = (code: string): boolean =>
  /^(\d[\d_]*|0x[\da-f_]+|0o[0-7_]+|0b[01_]+)$/i.test(
    code
      .replace(/\bcollate\b[ \t\n\r\f\v]*[\w.']+/gi, '')
      .replace(/[ \t\n\r\f\v()]/g, '')
      .replace(/^\++/, ''),
  );

const WRITING = new RegExp(String.raw`^(insert|update|delete|replace|merge)(?!${LETTER})`, 'i');
// A whole word: what follows is separated from it, so no text can be split in two ways.
const NAME = String.raw`[^ \t\n\r\f\v(),]+(?![^ \t\n\r\f\v(),])`;
const NAMES = String.raw`${NAME}(${SPACE}*,${SPACE}*${NAME})*`;
// The clauses of Postgres behind a recursive one, which name columns: `values` or `delete` among them is no verb.
const SEARCH = String.raw`(search${SPACE}+(depth|breadth)${SPACE}+first${SPACE}+by${SPACE}+${NAMES}${SPACE}+set${SPACE}+${NAME}${SPACE}*)?`;
// A constant can name its type: `date '…'`, `interval '…' day`.
const CONSTANT = String.raw`[^ \t\n\r\f\v]+(${SPACE}+'(${SPACE}+[a-z]+)?)?`;
const CYCLE = String.raw`(cycle${SPACE}+${NAMES}${SPACE}+set${SPACE}+${NAME}(${SPACE}+to${SPACE}+${CONSTANT}${SPACE}+default${SPACE}+${CONSTANT})?${SPACE}+using${SPACE}+${NAME}${SPACE}*)?`;
const COMMON_TABLE = String.raw`${NAME}${SPACE}*(\(\)${SPACE}*)?as${SPACE}*(not${SPACE}+)?(materialized${SPACE}*)?\(\)${SPACE}*${SEARCH}${CYCLE}`;
const COMMON_TABLES = new RegExp(String.raw`^with${SPACE}+(recursive${SPACE}+)?${COMMON_TABLE}(,${SPACE}*${COMMON_TABLE})*`, 'i');
const MAIN_VERB = new RegExp(
  String.raw`(?<!${LETTER})(select|values|table|insert|update|delete|replace|merge)(?!${LETTER})`,
  'i',
);

const LEADING = new RegExp(`^${SPACE}+`);
const WITH = new RegExp(String.raw`^with(?!${LETTER})`, 'i');

/**
 * Whether the statement writes rows, by its main verb: behind `with`, the one behind the common table expressions. SQLite
 * answers for any other statement with the count of the write before it.
 */
export function writesRows(code: string): boolean {
  let statement = code.replace(LEADING, '');

  if (WITH.test(statement)) {
    // What stands in brackets is no part of the main statement.
    let outside = '';
    let depth = 0;

    for (const char of statement) {
      if (char === '(') {
        if (!depth++) outside += '()';
      } else if (char === ')') depth--;
      else if (!depth) outside += char;
    }

    statement = MAIN_VERB.exec(outside.replace(COMMON_TABLES, ''))?.[0] ?? '';
  }

  return WRITING.test(statement);
}

/** A word that is no number and no function name before its `(`, or a string or quoted name, as {@link checkSql} leaves them. */
const MAY_NAME = new RegExp(String.raw`'|(?<!${LETTER})(?!\d+(?!${LETTER}))${LETTER}+(?!${LETTER}|${SPACE}*\()`);
const PLAIN_NAME = /^[A-Za-z_]\w*$/;

/**
 * Whether the code of a piece, as {@link checkSql} gives it, may name a column besides those it writes as `alias.column` with
 * one of `own`. In doubt it may.
 */
export function mayNameColumn(code: string, own: readonly string[]): boolean {
  let rest = code;

  for (const alias of own)
    if (PLAIN_NAME.test(alias))
      rest = rest.replace(new RegExp(String.raw`(?<!${LETTER}|[.'])${alias}${SPACE}*\.${SPACE}*[A-Za-z_]\w*`, 'g'), ' ');

  return MAY_NAME.test(rest);
}

const OPENS = /[ \t\n\r\f\v(,]$/;
const CLOSES = /^[ \t\n\r\f\v),]/;

/** The text between two pieces: a part never grows together with the letter or digit beside it (`$1` and `0`). */
export const joined = (before: string, part: string, after: string): string =>
  `${before === '' || OPENS.test(before) ? '' : ' '}${part}${after === '' || CLOSES.test(after) ? '' : ' '}`;
