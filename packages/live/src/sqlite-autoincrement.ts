type Token = { readonly kind: 'word' | 'ident' | 'string' | 'punct'; readonly text: string };

/** The tokens of an SQLite statement: comments and whitespace dropped, string literals and quoted identifiers as one token each, by their text. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];

  for (let at = 0; at < text.length;) {
    const char = text[at]!;

    if (/\s/.test(char)) at++;
    else if (text.startsWith('--', at)) at = text.indexOf('\n', at) === -1 ? text.length : text.indexOf('\n', at) + 1;
    else if (text.startsWith('/*', at)) at = text.indexOf('*/', at + 2) === -1 ? text.length : text.indexOf('*/', at + 2) + 2;
    else if (char === "'" || char === '"' || char === '`') {
      // The quote doubled is the quote itself.
      let name = '';

      at++;
      while (at < text.length) {
        if (text[at] === char) {
          if (text[at + 1] === char) name += char;
          else break;
        } else name += text[at];
        at++;
      }

      at++;
      tokens.push({ kind: char === "'" ? 'string' : 'ident', text: name });
    } else if (char === '[') {
      const end = text.indexOf(']', at);

      tokens.push({ kind: 'ident', text: text.slice(at + 1, end === -1 ? text.length : end) });
      at = end === -1 ? text.length : end + 1;
    } else if (/[\p{L}\p{N}_$]/u.test(char)) {
      let end = at;

      while (end < text.length && /[\p{L}\p{N}_$]/u.test(text[end]!)) end++;
      tokens.push({ kind: 'word', text: text.slice(at, end) });
      at = end;
    } else {
      tokens.push({ kind: 'punct', text: char });
      at++;
    }
  }

  return tokens;
}

const isWord = (token: Token | undefined, word: string): boolean => token?.kind === 'word' && token.text.toUpperCase() === word;

/** The definitions of a `create table` between its outer parentheses, split at the commas of that level. */
function definitions(tokens: readonly Token[]): Token[][] {
  const start = tokens.findIndex((token) => token.kind === 'punct' && token.text === '(');

  if (start === -1) return [];
  const found: Token[][] = [[]];
  let depth = 0;

  for (const token of tokens.slice(start)) {
    if (token.kind === 'punct' && token.text === '(') {
      if (depth++ === 0) continue;
    } else if (token.kind === 'punct' && token.text === ')') {
      if (--depth === 0) break;
    } else if (depth === 1 && token.kind === 'punct' && token.text === ',') {
      found.push([]);
      continue;
    }

    found.at(-1)!.push(token);
  }

  return found;
}

/** A name position takes a word, a quoted identifier, and (SQLite's legacy reading) a string. */
const isNameToken = (token: Token | undefined): token is Token =>
  token !== undefined && (token.kind === 'word' || token.kind === 'ident' || token.kind === 'string');
/** `id`, with the case of the letters of ASCII ignored (as SQLite reads a column named in a constraint). */
const isIdAnyCase = (token: Token): boolean =>
  token.text.length === 2 && 'iI'.includes(token.text[0]!) && 'dD'.includes(token.text[1]!);

/**
 * Whether the `create table` text of a SQLite table gives its column `id` the keyword `AUTOINCREMENT` as part of the key
 * (`id integer primary key autoincrement`, or `primary key (id autoincrement)`), not a word of a default, a comment or a name.
 * A key of the table may name `desc` for its column.
 */
export function idIsAutoincrement(createSql: string): boolean {
  return definitions(tokenize(createSql)).some((definition) => {
    const first = definition[0];

    if (isNameToken(first) && first.text === 'id') return columnKey(definition);

    return tableKey(definition);
  });
}

/** `id … [constraint name] primary key [asc] [on conflict x] autoincrement`. */
function columnKey(definition: readonly Token[]): boolean {
  let depth = 0;

  for (let at = 1; at < definition.length; at++) {
    const token = definition[at]!;

    if (token.kind === 'punct') depth += token.text === '(' ? 1 : token.text === ')' ? -1 : 0;
    if (depth !== 0 || !isWord(token, 'PRIMARY') || !isWord(definition[at + 1], 'KEY')) continue;
    let next = at + 2;

    if (isWord(definition[next], 'ASC')) next++;
    if (isWord(definition[next], 'ON') && isWord(definition[next + 1], 'CONFLICT')) next += 3;

    return isWord(definition[next], 'AUTOINCREMENT');
  }

  return false;
}

/** `[constraint name] primary key (id [collate x] [asc|desc] autoincrement)`: the one column of the key. */
function tableKey(definition: readonly Token[]): boolean {
  let at = isWord(definition[0], 'CONSTRAINT') ? 2 : 0;

  if (!isWord(definition[at], 'PRIMARY') || !isWord(definition[at + 1], 'KEY')) return false;
  at += 2;
  const column = definition[at + 1];

  if (definition[at]?.text !== '(' || !isNameToken(column) || !isIdAnyCase(column)) return false;
  const rest = definition.slice(at + 2);

  if (rest.some((token) => token.kind === 'punct' && token.text === ',')) return false;

  return rest.some((token) => isWord(token, 'AUTOINCREMENT'));
}
